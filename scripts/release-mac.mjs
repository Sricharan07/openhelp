/**
 * release-mac.mjs <folder>: turns the Mac apps from the "Build OpenHelp" workflow into
 * the files people download and the app updates from.
 *
 * The certificate stays on a developer's Mac, so this runs there. The folder holds
 * OpenHelp-mac-arm64.zip and OpenHelp-mac-x64.zip, and optionally the Windows installer.
 * Each app is signed and notarized, then packed again as a ZIP (for updates) and a DMG (for
 * people). latest-mac.yml and SHA256SUMS.txt are written next to them.
 *
 * Notarization uses the App Store Connect key in APPLE_API_KEY (a file path),
 * APPLE_API_KEY_ID and APPLE_API_ISSUER. Without one it uses the keychain profile in
 * APPLE_KEYCHAIN_PROFILE, "openhelp-notary" by default.
 * OPENHELP_SKIP_NOTARIZE=1 tries everything else. Such files are not for release.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** electron-builder writes one feed per run. Both Macs read the same file. */
export function mergeFeeds(arm64, x64) {
  const version = (feed) => /^version: (.+)$/m.exec(feed)[1];
  if (version(arm64) !== version(x64)) throw new Error(`Different versions: ${version(arm64)} and ${version(x64)}`);
  const files = (feed) => /^files:\n((?: .*\n)+)/m.exec(feed)[1];
  return arm64.replace(files(arm64), () => files(arm64) + files(x64));
}

/** How to sign in to Apple's notary service. The same choice as notarize.js makes. */
export function notaryLogin(env) {
  if (!env.APPLE_API_KEY || !env.APPLE_API_KEY_ID) return ['--keychain-profile', env.APPLE_KEYCHAIN_PROFILE];
  const issuer = env.APPLE_API_ISSUER ? ['--issuer', env.APPLE_API_ISSUER] : [];
  return ['--key', env.APPLE_API_KEY, '--key-id', env.APPLE_API_KEY_ID, ...issuer];
}

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

async function main(folder) {
  const require = createRequire(import.meta.url);
  const { signAsync } = require('@electron/osx-sign');
  const notarizeApp = require('./notarize.js');
  const { stapleWithRetry } = require('./staple-with-retry');
  const run = (command, ...args) => execFileSync(command, args, { stdio: 'inherit', cwd: root });

  const skip = process.env.OPENHELP_SKIP_NOTARIZE === '1';
  process.env.APPLE_KEYCHAIN_PROFILE ||= 'openhelp-notary';
  const login = notaryLogin(process.env);
  // Asked first: signing and packing take a while.
  if (!skip) execFileSync('xcrun', ['notarytool', 'history', ...login], { stdio: ['ignore', 'ignore', 'inherit'] });
  const identity = process.env.OPENHELP_SIGN_IDENTITY
    || /"(Developer ID Application: [^"]+)"/.exec(execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' }))?.[1];
  if (!identity) throw new Error('No Developer ID Application certificate in this keychain');

  const entitlements = (name) => path.join(root, 'build', name);
  const feeds = {};
  for (const arch of ['arm64', 'x64']) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), `openhelp-${arch}-`));
    const app = path.join(work, 'dmg', 'OpenHelp.app');
    const name = `OpenHelp-mac-${arch}`;
    try {
      run('ditto', '-x', '-k', path.join(folder, `${name}.zip`), path.dirname(app));
      await signAsync({
        app,
        identity,
        optionsForFile: (file) => ({
          hardenedRuntime: true,
          entitlements: entitlements(file === app ? 'entitlements.mac.plist' : 'entitlements.mac.inherit.plist'),
        }),
      });
      await notarizeApp({ electronPlatformName: 'darwin', appOutDir: path.dirname(app), packager: { appInfo: { productFilename: 'OpenHelp' } } });

      // The ZIP, its block map and its feed.
      run(process.execPath, require.resolve('electron-builder/cli.js'), '--mac', 'zip', `--${arch}`, '--prepackaged', app, '--publish', 'never',
        `--config.directories.output=${path.join(work, 'zip')}`);
      for (const file of [`${name}.zip`, `${name}.zip.blockmap`]) fs.copyFileSync(path.join(work, 'zip', file), path.join(folder, file));
      feeds[arch] = fs.readFileSync(path.join(work, 'zip', 'latest-mac.yml'), 'utf8');

      const dmg = path.join(folder, `${name}.dmg`);
      fs.symlinkSync('/Applications', path.join(work, 'dmg', 'Applications'));
      run('hdiutil', 'create', '-volname', 'OpenHelp', '-srcfolder', path.join(work, 'dmg'), '-fs', 'HFS+', '-format', 'UDZO', '-ov', dmg);
      run('codesign', '--sign', identity, '--timestamp', dmg);
      if (!skip) {
        run('xcrun', 'notarytool', 'submit', dmg, ...login, '--wait');
        await stapleWithRetry(dmg);
        run('spctl', '--assess', '--type', 'open', '--context', 'context:primary-signature', '--verbose', dmg);
        run('spctl', '--assess', '--type', 'execute', '--verbose', app);
      }
      run('codesign', '--verify', '--deep', '--strict', app);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
  fs.writeFileSync(path.join(folder, 'latest-mac.yml'), mergeFeeds(feeds.arm64, feeds.x64));

  const installers = fs.readdirSync(folder).filter((file) => /\.(dmg|exe)$/.test(file)).sort();
  const sums = [];
  for (const file of installers) {
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(path.join(folder, file))) hash.update(chunk);
    sums.push(`${hash.digest('hex')}  ${file}\n`);
  }
  fs.writeFileSync(path.join(folder, 'SHA256SUMS.txt'), sums.join(''));
  console.log(`Ready in ${folder}:\n${fs.readdirSync(folder).join('\n')}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('Usage: node scripts/release-mac.mjs <folder>');
  await main(path.resolve(process.argv[2]));
}
