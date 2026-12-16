// Browser extension setup: verify the real stage gates and the renderer contract.
import { STAGES } from '../../../lib/onboarding/stageCatalog.mjs';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SOURCE_PATH = resolve(__dirname, '../BrowserExtensionToaster.tsx');
const source = readFileSync(SOURCE_PATH, 'utf8');

const stage = STAGES.find(s => s.id === 'browser_extension');
const supported = { extensionSupported: true, isV2_8_OrNewer: true, extensionConnected: false };

test('source: uses documented DISMISS_KEY = openhelp_ext_connect_dismissed_v1', () => {
  // Constant may have alignment whitespace between name and `=`.
  assert.ok(/const\s+DISMISS_KEY\s*=\s*'openhelp_ext_connect_dismissed_v1'/.test(source),
    'DISMISS_KEY constant must equal openhelp_ext_connect_dismissed_v1');
});

test('the orchestrator gates the extension setup after permissions on the homepage', () => {
  assert.deepEqual(stage.requiresStages, ['permissions']);
  assert.equal(stage.triggers.requiresHomepageDuration, 5_000);
  assert.equal(stage.triggers.requiresForeground, true);
  assert.equal(stage.triggers.requiresMeetingInactive, true);
  assert.equal(stage.skipWhen(supported), false);
  assert.equal(stage.skipWhen({ ...supported, isV2_8_OrNewer: false }), true);
  assert.equal(stage.skipWhen({ ...supported, extensionSupported: false }), true);
});

test('source: opens extension guide URL via openExternal on CTA click', () => {
  assert.ok(source.includes('EXTENSION_GUIDE_URL'),
    'must define EXTENSION_GUIDE_URL constant');
  assert.ok(source.includes('github.com/Sricharan07/openhelp/tree/main/openhelp-browser'),
    'must reference the canonical extension setup guide');
  assert.doesNotMatch(source, /utm_source|chromewebstore\.google\.com/);
  assert.ok(source.includes('window.electronAPI?.openExternal?.(EXTENSION_GUIDE_URL)'),
    'CTA must call window.electronAPI.openExternal(EXTENSION_GUIDE_URL)');
});

test('source: subscribes to onPhoneMirrorStatus to auto-dismiss on connect', () => {
  assert.ok(source.includes('onPhoneMirrorStatus?.(info =>'),
    'must subscribe to onPhoneMirrorStatus');
  assert.ok(source.includes("if (info?.extensionConnected)"),
    'must check info.extensionConnected flag');
});

test('connected browsers skip the extension setup prompt', () => {
  assert.equal(stage.skipWhen({ ...supported, extensionConnected: true }), true);
});

test('source: indigo accent — distinct from violet trial and coral support', () => {
  assert.ok(source.includes("indigo: '#6366F1'"),
    'must use indigo #6366F1 as the primary accent');
  assert.ok(source.includes('#4F46E5'),
    'must use indigo gradient mid-stop #4F46E5');
  assert.ok(source.includes('#4338CA'),
    'must use indigo gradient deep stop #4338CA');
});

test('source: matches trial/support toaster spring config', () => {
  assert.ok(source.includes('stiffness: 290, damping: 25, mass: 0.82'),
    'must use spring { stiffness: 290, damping: 25, mass: 0.82 } — matches TrialPromoToaster');
});

test('source: copy strings are present and human-friendly', () => {
  assert.ok(source.includes('Faster answers. Fewer tokens.'),
    'headline copy conveys speed + cost benefits');
  assert.ok(source.includes('no screenshots, no copy-paste'),
    'body copy mentions screenshot avoidance');
  assert.ok(source.includes('~3× faster'),
    'benefit chip 1: ~3× faster responses');
  assert.ok(source.includes('−90% tokens'),
    'benefit chip 2: −90% tokens per turn');
  assert.ok(source.includes('Auto-detect'),
    'benefit chip 3: Auto-detect coding pages');
  assert.ok(source.includes('Install on Chrome'),
    'primary CTA label');
  assert.ok(source.includes("I don't want to"),
    'secondary dismiss label');
  assert.ok(source.includes('Browser Extension'),
    'eyebrow label');
});

test('source: NO generic Puzzle icon in the toaster (replaced by custom BrowserExtensionIcon)', () => {
  // The toaster used to import <Puzzle /> from lucide-react for both the
  // eyebrow row and the hero. Now uses the shared BrowserExtensionIcon
  // (browser-frame SVG) in both places. Verify no Puzzle import remains.
  assert.ok(!/import\s*\{[^}]*\bPuzzle\b[^}]*\}\s*from\s*'lucide-react'/.test(source),
    'toaster must NOT import Puzzle from lucide-react anymore');
  assert.ok(source.includes("from './BrowserExtensionIcon'"),
    'toaster must import the shared BrowserExtensionIcon');
});

test('source: respects prefers-reduced-motion via useReducedMotion()', () => {
  assert.ok(source.includes('useReducedMotion()'),
    'must call useReducedMotion to gate motion');
});

test('source: aria attributes for accessibility (dialog, labelled-by, labels)', () => {
  assert.ok(source.includes('role="dialog"'),
    'must set role=dialog on the card');
  assert.ok(source.includes('aria-modal="true"'),
    'must set aria-modal=true');
  assert.ok(source.includes('aria-labelledby="ext-toast-title"'),
    'must reference labelled-by for the headline');
  assert.ok(source.includes('id="ext-toast-title"'),
    'must set id on the headline for labelled-by');
  assert.ok(source.includes('aria-label="Install OpenHelp browser extension on Chrome"'),
    'CTA must have descriptive aria-label');
  assert.ok(source.includes('aria-label="Dismiss browser extension invitation"'),
    'dismiss must have descriptive aria-label');
});

test('source: Escape key triggers permanent dismiss', () => {
  assert.ok(source.includes("e.key === 'Escape'"),
    'must handle Escape key');
  assert.ok(source.includes('handlePermanentDismiss'),
    'Escape must call handlePermanentDismiss');
});

test('source: backdrop click triggers permanent dismiss', () => {
  assert.ok(source.includes("onClick={e => { if (e.target === e.currentTarget) handlePermanentDismiss(); }}"),
    'backdrop click must call handlePermanentDismiss');
});

test('source: all electronAPI access is optional-chained (safe under missing preload)', () => {
  // Strip lines that already guard the call (i.e. lines with `?.electronAPI`
  // or that appear inside an `if (window.electronAPI?....)` block — we
  // simply check that NO direct, un-chained `window.electronAPI.X(...)`
  // call exists at top-level scope).
  // We do a per-line check: any line that mentions `window.electronAPI`
  // must use `?.` somewhere on that line.
  const offendingLines = source.split('\n').filter(line => {
    if (!line.includes('window.electronAPI')) return false;
    return !line.includes('window.electronAPI?');
  });
  assert.equal(offendingLines.length, 0,
    `All electronAPI access must be optional-chained; offending lines:\n  ${offendingLines.join('\n  ')}`);
});

test('the orchestrator controls visibility unless explicitly forced for testing', () => {
  assert.ok(source.includes("new URLSearchParams(window.location.search).get('extToaster') === 'force'"));
  assert.ok(source.includes('const visible = isOpen || testForceShow;'));
  assert.ok(source.includes('if (!visible) return null;'));
  assert.ok(source.includes("localStorage.setItem(DISMISS_KEY, '1')"));
});

test('source: imports the shared BrowserExtensionIcon (used in both toaster and settings)', () => {
  assert.ok(source.includes("from './BrowserExtensionIcon'"),
    'toaster must import shared BrowserExtensionIcon component');
});
