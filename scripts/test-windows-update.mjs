/**
 * test-windows-update.mjs <installer> <folder with a newer installer and latest.yml>
 *
 * Installs OpenHelp, lets it find the newer version, quits it the normal way and checks
 * that it opens as the newer version. For a throwaway Windows machine such as a CI runner:
 * it installs for the current user.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const [installer, newer] = process.argv.slice(2).map((arg) => path.resolve(arg));
const wanted = /^version: (.+)$/m.exec(fs.readFileSync(path.join(newer, 'latest.yml'), 'utf8'))[1].trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, seconds, check) {
  for (let i = 0; i < seconds; i++) {
    const value = await Promise.resolve().then(check).catch(() => undefined);
    if (value) return console.log(`${what} (${i}s)`), value;
    await sleep(1000);
  }
  throw new Error(`Timed out: ${what}`);
}

const feed = http.createServer((request, response) => {
  const file = path.join(newer, path.basename(new URL(request.url, 'http://feed').pathname));
  console.log('feed:', request.method, path.basename(file), request.headers.range ?? '');
  if (!fs.existsSync(file)) return response.writeHead(404).end();
  response.writeHead(200, { 'content-length': fs.statSync(file).size });
  fs.createReadStream(file).pipe(response);
}).listen(8971, '127.0.0.1');

execFileSync(installer, ['/S'], { stdio: 'inherit' });
const programs = path.join(process.env.LOCALAPPDATA, 'Programs');
const exe = await until('installed', 120, () => fs.readdirSync(programs)
  .map((folder) => path.join(programs, folder, 'OpenHelp.exe')).find((file) => fs.existsSync(file)));
await until('installer finished', 120, () => fs.existsSync(path.join(path.dirname(exe), 'resources', 'app-update.yml')));
await sleep(5000);
const settings = path.join(path.dirname(exe), 'resources', 'app-update.yml');
const address = fs.readFileSync(settings, 'utf8');
console.log(address);
if (!/provider: github/.test(address)) throw new Error('This installer would not update from GitHub');
fs.writeFileSync(settings, `provider: generic\nurl: http://127.0.0.1:8971\n${/^updaterCacheDirName: .+$/m.exec(address)[0]}\n`);

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openhelp-update-'));
const start = () => spawn(exe, ['--inspect=8950', `--user-data-dir=${data}`], { stdio: 'ignore', env: { ...process.env, OPENHELP_TEST_USERDATA: data } });
/** Runs an expression in the app's main process. */
async function inApp(expression) {
  const [{ webSocketDebuggerUrl }] = await (await fetch('http://127.0.0.1:8950/json/list')).json();
  const socket = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const answer = new Promise((resolve) => { socket.onmessage = ({ data: text }) => resolve(JSON.parse(text).result?.result?.value); });
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: `(() => { const { app } = process.mainModule.require('electron'); return ${expression}; })()`, returnByValue: true } }));
  const value = await answer;
  socket.close();
  return value;
}

let app = start();
const old = await until('the installed version runs', 120, () => inApp('app.getVersion()'));
console.log(`version ${old}, newer is ${wanted}`);
if (old === wanted) throw new Error('Both installers are the same version');
await until('the newer version is ready', 600, () => JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).readyUpdate?.version === wanted);
if ((await inApp('app.getVersion()')) !== old) throw new Error('The running app was changed');
const closed = new Promise((resolve) => app.once('exit', resolve));
await inApp('setTimeout(() => app.quit(), 500) && true');
await closed;
console.log('quit');

await until('opens as the newer version', 300, async () => {
  if (!fs.existsSync(exe)) return false;
  // While the installer works, the file can be missing, locked or still the old one.
  const version = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Item '${exe}').VersionInfo.ProductVersion`], { encoding: 'utf8' }).trim();
  return version.startsWith(wanted);
});
await sleep(15000);
app = start();
const now = await until('runs', 120, () => inApp('app.getVersion()'));
app.kill();
feed.close();
if (now !== wanted) throw new Error(`Still ${now}`);
console.log(`PASSED: ${old} became ${now} after a normal quit`);
process.exit(0);
