import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPageContextFresh } from '../pageContextFreshness.ts';

test('automatic and manual DOM have independent expiry boundaries', () => {
  assert.equal(isPageContextFresh('page', 1000, true, 16000), true);
  assert.equal(isPageContextFresh('page', 1000, true, 16001), false);
  assert.equal(isPageContextFresh('page', 1000, false, 91000), true);
  assert.equal(isPageContextFresh('page', 1000, false, 91001), false);
});

test('empty or malformed captures cannot block fresh acquisition', () => {
  for (const text of ['', '   ', undefined, null, 42]) assert.equal(isPageContextFresh(text, null, false), false);
  assert.equal(isPageContextFresh('page', NaN, false), false);
});

test('untimestamped legacy manual DOM remains compatible', () => {
  assert.equal(isPageContextFresh('legacy manual page', null, false), true);
});
