import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeFeeds } from './release-mac.mjs';

const feed = (arch, version = '1.2.3') => `version: ${version}
files:
  - url: OpenHelp-mac-${arch}.zip
    sha512: ${arch}hash==
    size: 12
path: OpenHelp-mac-${arch}.zip
sha512: ${arch}hash==
releaseDate: '2026-01-02T03:04:05.000Z'
`;

test('one update feed covers both kinds of Mac', () => {
  assert.equal(mergeFeeds(feed('arm64'), feed('x64')), `version: 1.2.3
files:
  - url: OpenHelp-mac-arm64.zip
    sha512: arm64hash==
    size: 12
  - url: OpenHelp-mac-x64.zip
    sha512: x64hash==
    size: 12
path: OpenHelp-mac-arm64.zip
sha512: arm64hash==
releaseDate: '2026-01-02T03:04:05.000Z'
`);
});

test('two different versions are never released together', () => {
  assert.throws(() => mergeFeeds(feed('arm64'), feed('x64', '1.2.4')), /1\.2\.3.*1\.2\.4/);
});
