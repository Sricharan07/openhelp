import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { template } from './stack.mjs';

function files(ref) {
  return template(ref).Resources.Gateway.Metadata['AWS::CloudFormation::Init'].config.files;
}

test('self-hosted stacks do not download the public pilot site', () => {
  assert.equal(Object.keys(files()).some(path => path.startsWith('/srv/openhelp/')), false);
  assert.throws(() => template('main'));
  assert.throws(() => template('../unsafe'));
});

test('the pilot serves only versioned website assets alongside the API', () => {
  const ref = 'a'.repeat(40);
  const config = files(ref);
  const caddy = config['/etc/openhelp/Caddyfile'].content['Fn::Sub'];
  assert.match(caddy, /reverse_proxy 127\.0\.0\.1:8787/);
  const src = 'https://raw.githubusercontent.com/Sricharan07/openhelp/' + ref + '/downloads/';
  for (const [path, file] of Object.entries(config)) {
    if (!path.startsWith('/srv/openhelp/')) continue;
    const name = path.slice('/srv/openhelp/'.length);
    assert.equal(file.source, src + name);
    assert.ok(existsSync(new URL('../downloads/' + name, import.meta.url)));
    assert.ok(caddy.includes('/' + name));
  }
  const html = readFileSync(new URL('../downloads/index.html', import.meta.url), 'utf8');
  const releases = 'https://github.com/Sricharan07/openhelp/releases/';
  const signedMac = 'v0.1.0-mac.1';
  assert.ok(html.includes(releases + 'tag/' + signedMac));
  for (const asset of ['OpenHelp-mac-arm64.dmg', 'OpenHelp-mac-x64.dmg', 'SHA256SUMS.txt']) {
    assert.ok(html.includes(releases + 'download/' + signedMac + '/' + asset));
    assert.ok(!html.includes(releases + 'download/v0.1.0/' + asset));
  }
  assert.ok(html.includes(releases + 'download/v0.1.0/OpenHelp-win-x64.exe'));
});
