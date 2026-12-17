// Windows updates are copied into place file by file. Opening the app before the copy is
// done used to crash it ("Cannot find module 'sqlite-vec'") and leave it stuck.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isRunning, waitForInstaller } from './waitForInstaller.ts';

function setup({ busyChecks = 0, platform = 'win32', argv = ['OpenHelp.exe'], limitMs, files = ['OpenHelp-win-x64.exe', 'update-info.json'] } = {}) {
  const localAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'openhelp-wait-'));
  const pending = path.join(localAppData, 'openhelp-updater', 'pending');
  fs.mkdirSync(pending, { recursive: true });
  for (const name of files) fs.writeFileSync(path.join(pending, name), 'x');
  const run = { checked: [], slept: 0 };
  waitForInstaller({
    platform, argv, localAppData, limitMs,
    running: (file) => { run.checked.push(path.basename(file)); return busyChecks-- > 0; },
    sleep: (ms) => { run.slept += ms; },
  });
  fs.rmSync(localAppData, { recursive: true, force: true });
  return run;
}

test('on Windows, opening the app during an update waits until the installer is done', () => {
  const run = setup({ busyChecks: 3 });
  assert.equal(run.checked.length, 4);
  assert.ok(run.slept > 0);
  assert.deepEqual([...new Set(run.checked)], ['OpenHelp-win-x64.exe']);
});

test('a normal launch does not wait', () => {
  assert.equal(setup().slept, 0);
  assert.deepEqual(setup({ files: [] }), { checked: [], slept: 0 });
});

test('the copy that the installer itself opens does not wait for the installer', () => {
  assert.deepEqual(setup({ busyChecks: 99, argv: ['OpenHelp.exe', '--updated'] }), { checked: [], slept: 0 });
});

test('a file that stays locked cannot keep the app from opening', () => {
  const run = setup({ busyChecks: Infinity, limitMs: 10_000 });
  assert.ok(run.slept >= 10_000 && run.slept < 12_000, String(run.slept));
});

test('macOS swaps the whole app at once, so it never waits', () => {
  assert.deepEqual(setup({ busyChecks: 99, platform: 'darwin' }), { checked: [], slept: 0 });
});

test('a running program is recognized on Windows, and other files are left alone', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'openhelp-wait-')), 'idle.exe');
  fs.writeFileSync(file, 'unchanged');
  assert.equal(isRunning(file), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'unchanged');
  assert.equal(isRunning(path.join(path.dirname(file), 'missing.exe')), false);
  if (process.platform === 'win32') assert.equal(isRunning(process.execPath), true);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});
