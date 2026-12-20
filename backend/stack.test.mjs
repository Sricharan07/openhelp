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
  // A missing allowlist entry breaks the deployed site even when local previews work.
  const css = readFileSync(new URL('../downloads/assets/site.css', import.meta.url), 'utf8');
  const assets = [
    ...Array.from(html.matchAll(/(?:src|href|data-poses)="\/?assets\/([^"?#]+)/g), match => match[1]),
    ...Array.from(css.matchAll(/url\("([^"]+)"\)/g), match => match[1]),
  ];
  for (const asset of new Set(assets)) {
    assert.ok(config['/srv/openhelp/assets/' + asset], asset);
  }
  // Always the newest release, so a new version needs no new page.
  const releases = 'https://github.com/Sricharan07/openhelp/releases/latest';
  for (const asset of ['OpenHelp-mac-arm64.dmg', 'OpenHelp-mac-x64.dmg', 'OpenHelp-win-x64.exe', 'SHA256SUMS.txt']) {
    assert.ok(html.includes(`${releases}/download/${asset}"`), asset);
  }
  assert.doesNotMatch(html, /releases\/(tag|download)\//);
});

test('the homepage and demo use the same wave as the app icons', () => {
  const read = name => readFileSync(new URL('../downloads/' + name, import.meta.url), 'utf8');
  const mark = read('assets/mark.svg').match(/<g\b.*?<\/g>/s)[0];
  const html = read('index.html');
  assert.equal(html.match(/<symbol id="wave"[^>]*>(.*?)<\/symbol>/s)[1].trim(), mark);
  assert.equal(html.match(/href="#wave"/g).length, 3); // Header, call overlay and footer.
});
