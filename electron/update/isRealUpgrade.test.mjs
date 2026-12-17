// The rule that decides whether a release is newer than the running version.
//   - current < remote (real upgrade)         → true
//   - current > remote (downgrade attempt)    → false
//   - current == remote (no-op)               → false
//   - malformed versions (NaN, empty, junk)   → false
//   - pre-release suffixes (2.8.0-beta.1)     → stripped then compared
//   - leading "v" prefix                      → stripped
import test from 'node:test';
import assert from 'node:assert/strict';
import { isRealUpgrade } from './updates.ts';

test('current < remote → real upgrade (true)', () => {
  assert.equal(isRealUpgrade('2.8.0', '2.8.1'), true);
  assert.equal(isRealUpgrade('2.8.0', '2.9.0'), true);
  assert.equal(isRealUpgrade('2.8.0', '3.0.0'), true);
  assert.equal(isRealUpgrade('2.7.9', '2.8.0'), true);
  assert.equal(isRealUpgrade('2.8.0', '2.8.0.1'), true);
});

test('current > remote → downgrade rejected (false)', () => {
  assert.equal(isRealUpgrade('2.8.0', '2.7.0'), false);
  assert.equal(isRealUpgrade('2.8.0', '2.8.0-1'), false); // 2.8.0.0 vs 2.8.0.1 → wait
});

// NOTE: "2.8.0-1" parses to [2,8,0,1] (the `-1` is a pre-release suffix and is stripped),
// so that case is actually invalid input, not a downgrade. Add a real downgrade case:
test('current > remote → downgrade rejected (false, real downgrade)', () => {
  assert.equal(isRealUpgrade('2.8.1', '2.8.0'), false);
  assert.equal(isRealUpgrade('2.9.0', '2.8.0'), false);
  assert.equal(isRealUpgrade('3.0.0', '2.99.99'), false);
});

test('current == remote → no update (false)', () => {
  assert.equal(isRealUpgrade('2.8.0', '2.8.0'), false);
  assert.equal(isRealUpgrade('2.8.0', '2.8.0.0'), false); // padded-equal
});

test('malformed versions → false (never triggers update)', () => {
  assert.equal(isRealUpgrade('', ''), false);
  assert.equal(isRealUpgrade('2.8.0', ''), false);
  assert.equal(isRealUpgrade('', '2.8.0'), false);
  assert.equal(isRealUpgrade('2.8.0', 'junk'), false);
  assert.equal(isRealUpgrade('two.eight.zero', '2.8.0'), false);
  assert.equal(isRealUpgrade('2.8', '2.8.0'), false); // 1-part vs 3-part: pad → equal → false
  assert.equal(isRealUpgrade('2.8.0.0.0', '2.8.0'), false); // too many parts
});

test('pre-release suffixes are stripped before comparison', () => {
  // 2.8.0-beta.1 → 2.8.0 → stripped. So "2.8.0-beta.1" vs "2.8.0" → equal (after strip) → false
  assert.equal(isRealUpgrade('2.8.0', '2.8.0-beta.1'), false);
  // "2.7.0-beta.5" → 2.7.0 vs current "2.8.0" → strictly older → false
  assert.equal(isRealUpgrade('2.8.0', '2.7.0-beta.5'), false);
  // "2.9.0-rc.1" → 2.9.0 vs current "2.8.0" → strictly newer → true
  assert.equal(isRealUpgrade('2.8.0', '2.9.0-rc.1'), true);
});

test('leading "v" prefix is stripped before comparison', () => {
  assert.equal(isRealUpgrade('2.8.0', 'v2.7.0'), false);  // downgrade
  assert.equal(isRealUpgrade('2.8.0', 'v2.8.1'), true);   // upgrade
  assert.equal(isRealUpgrade('2.8.0', 'v2.8.0'), false);  // equal
});

test('v2.7.0-not-newer-than-2.8.0 (the prod bug from the user report)', () => {
  // This is the exact scenario: current=2.8.0, remote says "2.7.0".
  // Pre-fix: update-available event fired, broadcast went to renderer.
  // Post-fix: we ignore + broadcast update-not-available with ignored=true.
  assert.equal(isRealUpgrade('2.8.0', '2.7.0'), false);
});


// ── F-708 (audit/autopilot-2026-08-18) ────────────────────────────────────────
// stripPre is applied to BOTH operands, so 2.1.0-beta.2 -> 2.1.0 compared equal
// and a user on a prerelease was told "update not available" for the matching
// stable — stuck until the next minor. Prereleases do ship here (tags
// v2.1.0-beta.1/.2; generateUpdatesFilesForAllChannels: true).
test('F-708: a prerelease accepts the matching stable as an upgrade', () => {
  assert.equal(isRealUpgrade('2.1.0-beta.2', '2.1.0'), true);
  assert.equal(isRealUpgrade('v2.1.0-beta.1', '2.1.0'), true);
});

test('F-708: every other equal-version case stays blocked', () => {
  assert.equal(isRealUpgrade('2.1.0', '2.1.0'), false, 'same stable');
  assert.equal(isRealUpgrade('2.1.0', '2.1.0-beta.2'), false, 'stable must not accept a prerelease');
  assert.equal(isRealUpgrade('2.1.0-beta.1', '2.1.0-beta.1'), false, 'same prerelease');
  assert.equal(isRealUpgrade('2.2.0', '2.1.0'), false, 'downgrade still blocked');
});
