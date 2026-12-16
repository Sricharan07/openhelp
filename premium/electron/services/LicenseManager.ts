import * as fs from 'fs';
import * as path from 'path';
import { app, safeStorage } from 'electron';
import { loadNativeModule, NativeModule } from '../../../electron/audio/nativeModuleLoader';
import { classifyProVerify } from './licenseVerifyPolicy';
import { openHelpOrigin } from '../../../electron/services/openHelpEndpoint';

type Provider = 'openhelp_api' | 'gumroad' | 'dodo' | string;

interface StoredLicense {
  key: string;
  hwid: string;
  activatedAt: string;
  provider?: Provider;
  instanceId?: string;
  plan?: string;
}

export interface LicenseResult {
  success: boolean;
  skipped?: boolean;
  error?: string;
  plan?: string;
}

const GLOBAL_KEY = '__openhelpLicenseManagerV1__';

// Persists license state locally while keeping provider verification semantics
// explicit and testable for this self-hosted build.
export class LicenseManager {
  public static instance: LicenseManager | undefined;
  public cachedPremium: boolean | null = null;

  private readonly nativeModule: NativeModule | null;
  private readonly licensePath: string;

  private constructor() {
    this.nativeModule = loadNativeModule();
    const userData = process.env.OPENHELP_TEST_USERDATA || app.getPath('userData');
    this.licensePath = path.join(userData, 'license.enc');
  }

  static getInstance(): LicenseManager {
    const root = globalThis as any;
    const existing = root[GLOBAL_KEY] as LicenseManager | undefined;
    if (existing) return existing;
    const manager = LicenseManager.instance ?? new LicenseManager();
    LicenseManager.instance = manager;
    root[GLOBAL_KEY] = manager;
    return manager;
  }

  getHardwareId(): string {
    try {
      return this.nativeModule?.getHardwareId() || 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  private readPayload(): StoredLicense | null {
    try {
      if (!fs.existsSync(this.licensePath) || !safeStorage.isEncryptionAvailable()) return null;
      const value = JSON.parse(safeStorage.decryptString(fs.readFileSync(this.licensePath)));
      return value && typeof value.key === 'string' ? value as StoredLicense : null;
    } catch {
      return null;
    }
  }

  private isUsable(payload: StoredLicense | null): payload is StoredLicense {
    if (!payload) return false;
    if (payload.provider === 'openhelp_api') return true;
    const hardwareId = this.getHardwareId();
    return hardwareId !== 'unavailable' && Boolean(payload.hwid) && payload.hwid === hardwareId;
  }

  private removeLocalLicenseFile(): void {
    for (const suffix of ['', '.tmp']) {
      try { fs.rmSync(this.licensePath + suffix, { force: true }); } catch { /* best effort */ }
    }
  }

  private perpetualWriteGuard(replacePerpetual: boolean): LicenseResult | null {
    const existing = this.readPayload();
    if (!existing || existing.provider === 'openhelp_api' || replacePerpetual) return null;

    const hardwareId = this.getHardwareId();
    if (hardwareId !== 'unavailable' && existing.hwid && existing.hwid !== hardwareId) return null;
    if (hardwareId === 'unavailable') {
      return {
        success: false,
        skipped: true,
        error: 'The existing perpetual license cannot be verified because the native hardware module is unavailable.',
      };
    }
    return { success: false, skipped: true };
  }

  isPremium(): boolean {
    if (this.cachedPremium !== null) return this.cachedPremium;
    this.cachedPremium = this.isUsable(this.readPayload());
    return this.cachedPremium;
  }

  getLicenseDetails(): { isPremium: boolean; plan?: string; provider?: string; activatedAt?: string } {
    if (this.cachedPremium === false) return { isPremium: false };
    const payload = this.readPayload();
    if (!this.isUsable(payload)) {
      this.cachedPremium = false;
      return { isPremium: false };
    }
    this.cachedPremium = true;
    return {
      isPremium: true,
      plan: payload.plan,
      provider: payload.provider,
      activatedAt: payload.activatedAt,
    };
  }

  async storeLicense(
    key: string,
    provider: Provider,
    instanceId?: string,
    plan?: string,
    replacePerpetual = false,
  ): Promise<LicenseResult> {
    const guarded = this.perpetualWriteGuard(replacePerpetual);
    if (guarded) return guarded;
    try {
      fs.mkdirSync(path.dirname(this.licensePath), { recursive: true });
      const payload: StoredLicense = {
        key,
        provider,
        hwid: provider === 'openhelp_api' ? '' : (this.getHardwareId() === 'unavailable' ? '' : this.getHardwareId()),
        activatedAt: new Date().toISOString(),
        ...(instanceId ? { instanceId } : {}),
        ...(plan ? { plan } : {}),
      };
      const tempPath = `${this.licensePath}.tmp`;
      fs.writeFileSync(tempPath, safeStorage.encryptString(JSON.stringify(payload)), { mode: 0o600 });
      fs.renameSync(tempPath, this.licensePath);
      this.cachedPremium = true;
      return { success: true, plan };
    } catch (error) {
      try { fs.rmSync(`${this.licensePath}.tmp`, { force: true }); } catch { /* best effort */ }
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async activateWithApiKey(key: string): Promise<LicenseResult> {
    const guarded = this.perpetualWriteGuard(false);
    if (guarded) return guarded;
    try {
      const response = await fetch(`${openHelpOrigin()}/v1/pro/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ key }),
      });
      let body: any = null;
      try { body = await response.json(); } catch { /* policy handles malformed bodies */ }
      const decision = classifyProVerify(response.status, body);
      if (decision !== 'active') {
        return { success: false, error: decision === 'revoke' ? 'This subscription is not active.' : 'Unable to verify the subscription right now.' };
      }
      return this.storeLicense(key, 'openhelp_api', undefined, body?.plan);
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async activateLicense(key: string): Promise<LicenseResult> {
    if (/^openhelp_sk_/i.test(key)) {
      const result = await this.activateWithApiKey(key);
      if (result.skipped && !result.error) return { ...result, error: 'A perpetual Pro license is already active; the new key was not applied.' };
      return result;
    }

    const dodo = this.nativeModule?.verifyDodoKey;
    if (dodo) {
      try {
        const result = await dodo(key, 'OpenHelp desktop');
        const ok = /^OK(?::(.*))?$/i.exec(result);
        const duplicate = /^ERR:dodo:duplicate(?::(.*))?$/i.exec(result);
        if (ok || duplicate) {
          return this.storeLicense(key, 'dodo', ok?.[1] || duplicate?.[1] || undefined, undefined, true);
        }
        if (/^ERR:dodo:limit_reached/i.test(result)) {
          try {
            const validated = await this.nativeModule?.validateDodoKey?.(key);
            if (/^OK$/i.test(validated ?? '')) return this.storeLicense(key, 'dodo', undefined, undefined, true);
          } catch { /* an unvalidated key must not displace an existing license */ }
        }
      } catch { /* try Gumroad below */ }
    }

    try {
      const result = await this.nativeModule?.verifyGumroadKey(key);
      if (typeof result === 'string' && /^OK(?::|$)/i.test(result)) {
        return this.storeLicense(key, 'gumroad', undefined, undefined, true);
      }
    } catch { /* report the unified activation failure below */ }
    return { success: false, error: 'The license could not be validated.' };
  }

  async isPremiumAsync(): Promise<boolean> {
    const payload = this.readPayload();
    if (!this.isUsable(payload)) {
      this.cachedPremium = false;
      return false;
    }
    if (payload.provider !== 'openhelp_api') {
      this.cachedPremium = true;
      return true;
    }
    try {
      const response = await fetch(`${openHelpOrigin()}/v1/pro/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${payload.key}` },
        body: JSON.stringify({ key: payload.key }),
      });
      let body: any = null;
      try { body = await response.json(); } catch { /* keep on malformed response */ }
      const decision = classifyProVerify(response.status, body);
      if (decision === 'active') return (this.cachedPremium = true);
      if (decision === 'revoke') {
        this.cachedPremium = false;
        this.removeLocalLicenseFile();
        return false;
      }
      return (this.cachedPremium = true);
    } catch {
      return (this.cachedPremium = true);
    }
  }

  async deactivate(): Promise<void> {
    this.cachedPremium = false;
    this.removeLocalLicenseFile();
  }
}
