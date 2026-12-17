// The app keeps itself up to date from this project's own GitHub releases, whose address
// electron-builder writes into the package (build.publish in package.json).
//
// It checks at launch and then every hour, downloads in the background, and the operating
// system's installer puts the new version in place when the app quits, so the next launch
// is the new version. If the computer was shut down before that could happen, the next
// launch installs it. A live session always comes first: nothing downloads or restarts
// while one is on.

import type { AppUpdater, CancellationToken } from 'electron-updater';

/** Why this copy cannot replace itself. */
export type NoUpdates = 'development' | 'unsupported' | 'unsigned' | 'move' | 'portable';

export type UpdateState =
  | { status: 'off'; reason: NoUpdates }
  | { status: 'current' }
  | { status: 'checking' }
  /** Found, but a live session is on. */
  | { status: 'waiting'; version: string }
  | { status: 'downloading'; version: string; percent: number }
  | { status: 'ready'; version: string }
  | { status: 'installing'; version: string }
  | { status: 'failed' };

/** An update that was ready when the app last ran. `tried` stops a restart loop. */
export interface RememberedUpdate { version: string; tried: boolean }

export interface Updates {
  state(): UpdateState;
  check(): void;
  install(): void;
  /** A live session started or ended. */
  sessionChanged(): void;
}

export function createUpdates(deps: {
  updater: AppUpdater;
  version: string;
  off?: NoUpdates;
  newToken: () => CancellationToken;
  inSession: () => boolean;
  changed: (state: UpdateState) => void;
  remembered: () => RememberedUpdate | undefined;
  remember: (update: RememberedUpdate) => void;
  /** While true, windows that hide instead of closing let the app quit. */
  setQuitting: (quitting: boolean) => void;
}): Updates {
  const { updater, version } = deps;
  const fromLastRun = deps.remembered();
  let state: UpdateState = deps.off ? { status: 'off', reason: deps.off } : { status: 'current' };
  let download: CancellationToken | undefined;

  const set = (next: UpdateState) => { state = next; deps.changed(next); };
  const failed = (error: unknown) => {
    console.warn('[Updates]', error instanceof Error ? error.message : error);
    if (state.status === 'installing') deps.setQuitting(false);
    set({ status: 'failed' });
  };

  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;
  updater.allowDowngrade = false;
  updater.allowPrerelease = false;
  // The library adds a random id for this installation to every request. Nobody needs it.
  updater.requestHeaders = { 'x-user-staging-id': '' };
  updater.logger = { info: () => {}, warn: (m) => console.warn('[Updates]', m), error: (m) => console.error('[Updates]', m) };
  updater.on('download-progress', ({ percent }) => {
    if (state.status === 'downloading') set({ ...state, percent: Math.floor(percent) });
  });
  // macOS checks the new version's signature after the download has finished.
  updater.on('error', (error) => { if (state.status === 'ready' || state.status === 'installing') failed(error); });

  async function fetch(next: string): Promise<void> {
    if (deps.inSession()) return set({ status: 'waiting', version: next });
    set({ status: 'downloading', version: next, percent: 0 });
    const token = download = deps.newToken();
    try {
      await updater.downloadUpdate(token);
    } catch (error) {
      if (deps.inSession()) return set({ status: 'waiting', version: next });
      return failed(error);
    } finally {
      download = undefined;
    }
    set({ status: 'ready', version: next });
    const missed = fromLastRun?.version === next && !fromLastRun.tried;
    deps.remember({ version: next, tried: fromLastRun?.version === next });
    if (missed) install();
  }

  async function look(): Promise<void> {
    set({ status: 'checking' });
    try {
      const found = await updater.checkForUpdates();
      const next = found?.isUpdateAvailable ? found.updateInfo.version : version;
      if (isRealUpgrade(version, next)) await fetch(next);
      else set({ status: 'current' });
    } catch (error) {
      failed(error);
    }
  }

  function install(): void {
    if (state.status !== 'ready' || deps.inSession()) return;
    set({ status: 'installing', version: state.version });
    deps.setQuitting(true);
    updater.quitAndInstall(true, true);
  }

  return {
    state: () => state,
    check: () => { if (state.status === 'current' || state.status === 'failed') void look(); },
    install,
    sessionChanged: () => {
      if (deps.inSession()) download?.cancel();
      else if (state.status === 'waiting') void fetch(state.version);
    },
  };
}

/** Undefined when this copy can replace itself. */
export async function whyNoUpdates(deps: {
  platform: NodeJS.Platform;
  exe: string;
  packaged: boolean;
  env: NodeJS.ProcessEnv;
  /** What `codesign --display` says about a bundle. Only used on macOS. */
  describeSignature: (bundle: string) => Promise<string>;
}): Promise<NoUpdates | undefined> {
  const { platform, exe } = deps;
  if (!deps.packaged) return 'development';
  if (platform === 'win32') return deps.env.PORTABLE_EXECUTABLE_FILE ? 'portable' : undefined;
  if (platform !== 'darwin') return 'unsupported';
  // Opened from the disk image, or from a temporary place macOS chose: both are read-only.
  if (exe.startsWith('/Volumes/') || exe.includes('/AppTranslocation/')) return 'move';
  // macOS only replaces an app with one signed by the same developer.
  const bundle = exe.slice(0, exe.indexOf('.app/') + '.app'.length);
  const signature = await deps.describeSignature(bundle).catch(() => '');
  return /^TeamIdentifier=(?!not set)/m.test(signature) ? undefined : 'unsigned';
}

/**
 * Is `remote` strictly newer than `current`?
 *
 * The updater asks this before it downloads anything, so a stale or repointed
 * release can never move someone to a version at or below theirs. Accepts only
 * X[.Y[.Z[.B]]] in digits, with an optional leading "v" and a pre-release suffix;
 * anything else is not an upgrade.
 */
export function isRealUpgrade(current: string, remote: string): boolean {
  const parse = (version: string): number[] | null => {
    const parts = version.replace(/^v/, '').replace(/-.*$/, '').split('.');
    if (parts.length > 4 || !parts.every((part) => /^\d+$/.test(part))) return null;
    return [0, 1, 2, 3].map((i) => Number(parts[i] ?? 0));
  };
  const from = parse(current);
  const to = parse(remote);
  if (!from || !to) return false;
  const different = [0, 1, 2, 3].find((i) => to[i] !== from[i]);
  if (different !== undefined) return to[different] > from[different];
  // F-708: the same numbers. A pre-release is older than the stable of its own version.
  return current.includes('-') && !remote.includes('-');
}
