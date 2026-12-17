// On Windows an update is installed by copying the new files into place one by one, which takes
// a while on a slow disk. Opening the app in that time used to start it with half its modules
// missing. So before anything else loads, wait for the installer to finish. If the installer
// then opens the app itself, the single-instance lock keeps one of the two.
//
// macOS swaps the whole app at once, so there is nothing to wait for.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Windows refuses to open a running program for writing. Nothing is written here. */
export function isRunning(file: string): boolean {
  try {
    fs.closeSync(fs.openSync(file, 'r+'));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EBUSY';
  }
}

// Synchronous, because the modules imported after this one must not load yet.
const pause = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export function waitForInstaller({
  platform = process.platform,
  argv = process.argv,
  localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  running = isRunning,
  sleep = pause,
  limitMs = 180_000,
}: {
  platform?: NodeJS.Platform;
  argv?: string[];
  localAppData?: string;
  running?: (file: string) => boolean;
  sleep?: (ms: number) => void;
  limitMs?: number;
} = {}): void {
  // The installer opens the app with --updated while it is itself still running.
  if (platform !== 'win32' || argv.includes('--updated')) return;
  // Where electron-updater keeps the installer it runs (updaterCacheDirName in app-update.yml).
  const pending = path.join(localAppData, 'openhelp-updater', 'pending');
  let installers: string[];
  try {
    installers = fs.readdirSync(pending).filter((name) => name.endsWith('.exe')).map((name) => path.join(pending, name));
  } catch {
    return; // This copy has never downloaded an update.
  }
  const step = 250;
  for (let waited = 0; waited < limitMs && installers.some((file) => running(file)); waited += step) sleep(step);
}

waitForInstaller();
