// The app updates itself from this project's own releases: it downloads while nothing live is
// going on and installs when it quits, so the next launch is the new version. The updater
// library is the only stand-in here. Where macOS and Windows differ, both are exercised.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createUpdates, whyNoUpdates } from './updates.ts';

const settle = () => new Promise(resolve => setTimeout(resolve, 5));

function setup({ latest = '0.2.1', version = '0.2.0', off, remembered, failCheck } = {}) {
  const calls = [];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      calls.push('check');
      if (failCheck) { const error = new Error(failCheck); this.emit('error', error); throw error; }
      return { isUpdateAvailable: latest !== version, updateInfo: { version: latest } };
    },
    downloadUpdate(token) {
      calls.push('download');
      return new Promise((resolve, reject) => { updater.finish = resolve; token.cancel = () => { calls.push('cancel'); reject(new Error('cancelled')); }; });
    },
    quitAndInstall: (...args) => calls.push(['install', ...args]),
  });
  const run = { updater, calls, states: [], live: false, memory: remembered, quitting: false };
  run.updates = createUpdates({
    updater, version, off,
    newToken: () => ({ cancel() {} }),
    inSession: () => run.live,
    changed: state => run.states.push(state.status),
    remember: value => { run.memory = value; }, remembered: () => run.memory,
    setQuitting: value => { run.quitting = value; },
  });
  return run;
}

test('an update found at launch is downloaded in the background and waits for the app to quit', async () => {
  const run = setup();
  run.updates.check(); await settle();
  assert.deepEqual(run.updates.state(), { status: 'downloading', version: '0.2.1', percent: 0 });
  run.updater.emit('download-progress', { percent: 41.7 });
  assert.equal(run.updates.state().percent, 41);
  run.updater.finish(); await settle();
  assert.deepEqual(run.updates.state(), { status: 'ready', version: '0.2.1' });
  assert.equal(run.updater.autoInstallOnAppQuit, true);
  assert.deepEqual(run.calls, ['check', 'download'], 'the app is not restarted under the user');
});

test('an older or equal version is never installed', async () => {
  for (const latest of ['0.1.9', '0.2.0', '0.2.0-beta.1', 'nonsense']) {
    const run = setup({ latest });
    run.updates.check(); await settle();
    assert.deepEqual(run.updates.state(), { status: 'current' }, latest);
    assert.ok(!run.calls.includes('download'), latest);
  }
  assert.equal(setup().updater.allowDowngrade, false);
  assert.equal(setup().updater.allowPrerelease, false);
});

test('nothing is downloaded during a live session, and the download resumes after it', async () => {
  const run = setup();
  run.live = true;
  run.updates.check(); await settle();
  assert.deepEqual(run.updates.state(), { status: 'waiting', version: '0.2.1' });
  assert.ok(!run.calls.includes('download'));
  run.live = false; run.updates.sessionChanged(); await settle();
  assert.equal(run.updates.state().status, 'downloading');
});

test('a session that starts during a download stops it', async () => {
  const run = setup();
  run.updates.check(); await settle();
  run.live = true; run.updates.sessionChanged(); await settle();
  assert.ok(run.calls.includes('cancel'));
  assert.deepEqual(run.updates.state(), { status: 'waiting', version: '0.2.1' });
  run.live = false; run.updates.sessionChanged(); await settle();
  run.updater.finish(); await settle();
  assert.equal(run.updates.state().status, 'ready');
});

test('"Restart to update" installs quietly and reopens the app, but never during a session', async () => {
  const run = setup();
  run.updates.install();
  assert.equal(run.quitting, false, 'nothing to install yet');
  run.updates.check(); await settle(); run.updater.finish(); await settle();
  run.live = true; run.updates.install();
  assert.equal(run.quitting, false);
  run.live = false; run.updates.install();
  assert.equal(run.quitting, true, 'windows that hide on close would otherwise block the quit');
  assert.deepEqual(run.calls.at(-1), ['install', true, true]);
  assert.equal(run.updates.state().status, 'installing');
});

test('an update that was ready but did not install is installed at the next launch, once', async () => {
  const run = setup({ remembered: { version: '0.2.1', tried: false } });
  run.updates.check(); await settle(); run.updater.finish(); await settle();
  assert.deepEqual(run.calls.at(-1), ['install', true, true]);
  assert.deepEqual(run.memory, { version: '0.2.1', tried: true });

  const again = setup({ remembered: run.memory });
  again.updates.check(); await settle(); again.updater.finish(); await settle();
  assert.deepEqual(again.updates.state(), { status: 'ready', version: '0.2.1' }, 'no restart loop');
});

test('an update downloaded this time is remembered for the next launch', async () => {
  const run = setup();
  run.updates.check(); await settle(); run.updater.finish(); await settle();
  assert.deepEqual(run.memory, { version: '0.2.1', tried: false });
});

test('a failed check says so, and the next one can succeed', async () => {
  const run = setup({ failCheck: 'net::ERR_INTERNET_DISCONNECTED' });
  run.updates.check(); await settle();
  assert.equal(run.updates.state().status, 'failed');
  run.updater.checkForUpdates = async () => ({ isUpdateAvailable: false, updateInfo: { version: '0.2.0' } });
  run.updates.check(); await settle();
  assert.equal(run.updates.state().status, 'current');
});

test('a file that macOS rejects after the download is reported and is not offered', async () => {
  const run = setup();
  run.updates.check(); await settle(); run.updater.finish(); await settle();
  run.updater.emit('error', new Error('Code signature did not pass validation'));
  assert.equal(run.updates.state().status, 'failed');
  run.updates.install();
  assert.equal(run.quitting, false);
});

test('when the installer cannot start, windows hide on close again', async () => {
  const run = setup();
  run.updates.check(); await settle(); run.updater.finish(); await settle();
  run.updates.install();
  run.updater.emit('error', new Error('EACCES'));
  assert.equal(run.quitting, false);
  assert.equal(run.updates.state().status, 'failed');
});

test('checking twice at once makes one request, and a ready update is kept', async () => {
  const run = setup();
  run.updates.check(); run.updates.check(); await settle();
  run.updater.finish(); await settle();
  run.updates.check(); await settle();
  assert.deepEqual(run.calls, ['check', 'download']);
  assert.equal(run.updates.state().status, 'ready');
});

test('a copy that cannot update itself says why and makes no request', async () => {
  const run = setup({ off: 'unsigned' });
  run.updates.check(); run.updates.sessionChanged(); await settle();
  assert.deepEqual(run.updates.state(), { status: 'off', reason: 'unsigned' });
  assert.deepEqual(run.calls, []);
});

test('no identifier is sent with a check', () => {
  assert.equal(setup().updater.requestHeaders['x-user-staging-id'], '');
});

const signed = 'Identifier=io.github.sricharan07.openhelp\nTeamIdentifier=9J7WF959LX\n';
const adHoc = 'Identifier=io.github.sricharan07.openhelp\nSignature=adhoc\nTeamIdentifier=not set\n';
const place = (platform, exe, output, extra = {}) =>
  whyNoUpdates({ platform, exe, packaged: true, env: {}, describeSignature: async () => output, ...extra });

test('macOS updates only a signed copy that was moved out of the disk image', async () => {
  const app = '/Applications/OpenHelp.app/Contents/MacOS/OpenHelp';
  assert.equal(await place('darwin', app, signed), undefined);
  assert.equal(await place('darwin', app, adHoc), 'unsigned');
  assert.equal(await whyNoUpdates({ platform: 'darwin', exe: app, packaged: true, env: {}, describeSignature: async () => { throw new Error('not signed at all'); } }), 'unsigned');
  assert.equal(await place('darwin', '/Volumes/OpenHelp/OpenHelp.app/Contents/MacOS/OpenHelp', signed), 'move');
  assert.equal(await place('darwin', '/private/var/folders/x/AppTranslocation/1/d/OpenHelp.app/Contents/MacOS/OpenHelp', signed), 'move');
});

test('Windows updates an installed copy, not the portable one', async () => {
  const exe = 'C:\\Users\\Some User\\AppData\\Local\\Programs\\OpenHelp\\OpenHelp.exe';
  const neverAsked = { describeSignature: async () => { throw new Error('codesign is macOS only'); } };
  assert.equal(await place('win32', exe, '', neverAsked), undefined);
  assert.equal(await place('win32', exe, '', { ...neverAsked, env: { PORTABLE_EXECUTABLE_FILE: exe } }), 'portable');
});

test('a development run never updates', async () => {
  assert.equal(await place('darwin', '/x/Electron', signed, { packaged: false }), 'development');
  assert.equal(await place('win32', 'C:\\x\\electron.exe', '', { packaged: false }), 'development');
  assert.equal(await place('linux', '/opt/openhelp', ''), 'unsupported');
});
