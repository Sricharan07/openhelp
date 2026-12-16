import { app } from 'electron';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';

let localId: string | null = null;

// Preserve the optional memory provider's per-install scope, without install reporting.
export function getOrCreateInstallId(): string {
    if (localId) return localId;
    const candidate = randomUUID();
    try {
        const file = path.join(app.getPath('userData'), 'install_id.txt');
        if (fs.existsSync(file)) {
            const existing = fs.readFileSync(file, 'utf8').trim();
            if (existing) return (localId = existing);
        } else {
            try {
                fs.writeFileSync(file, candidate, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
            } catch (error: any) {
                if (error?.code !== 'EEXIST') throw error;
                const existing = fs.readFileSync(file, 'utf8').trim();
                if (existing) return (localId = existing);
            }
        }
    } catch {
        // An unavailable profile directory must not interrupt a meeting.
    }
    return (localId = candidate);
}

export async function sendAnonymousInstallPing(): Promise<void> {}
export const InstallPingManager = { getOrCreateInstallId, sendAnonymousInstallPing };
