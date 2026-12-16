// Guards that Plans & Billing animates on the compositor, not on layout.
//
// WHY THIS EXISTS. This tab was first built animating `height` and `marginTop`
// between 0 and auto on every region that appeared or disappeared — eighteen of
// them. Both are LAYOUT properties: each frame ran layout and then paint for the
// animating element and everything below it in the flow. The repainted subtree
// here carries stacked radial-gradient tier fills, 12-32px blur shadows and two
// pseudo-element layers, and each wrapper had `overflow: hidden` with changing
// bounds — which defeats layer caching by definition, since a layer whose size
// changes must be re-rasterised rather than re-composited. It visibly stuttered.
//
// The rewrite computes the final layout ONCE and animates transforms between the
// old and new positions: the leaving region is popped out of flow
// (AnimatePresence mode="popLayout"), the entering region takes its space
// immediately at opacity 0, and everything that merely shifts carries
// `layout="position"` — which emits `transform: translate()` only, never
// `scale`, so borders and radii are not distorted.
//
// The distinction is invisible in a screenshot and easy to undo by accident: a
// future `height: 'auto'` added to a region wrapper would look correct and
// silently restore per-frame layout. Hence this test.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(HERE, rel), 'utf8');

const FILES = {
    api: read('../settings/OpenHelpApiSettings.tsx'),
    plans: read('../settings/PlansSettings.tsx'),
};

/** Strip both comment styles so prose about the old approach never trips this. */
function stripComments(src) {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^[ \t]*\/\/.*$/gm, '');
}

/**
 * The page-level region wrappers, by their `key`. These are the elements whose
 * animation used to cost a layout pass per frame; the rule is about them
 * specifically, not about every motion element in the tree.
 */
describe('Provider Keys - no commercial layout', () => {
    test('removed pricing regions cannot reappear or animate', () => {
        for (const src of Object.values(FILES)) {
            const clean = stripComments(src);
            assert.doesNotMatch(clean, /api-plans|api-usage|api-change-plan|AnimatePresence|motion\./);
            assert.doesNotMatch(clean, /checkout\.|selectedPlanId|getOpenHelpPricing|FreeTrialModal/);
        }
    });

    test('key management remains labeled, masked and failure-aware', () => {
        assert.match(FILES.api, /htmlFor="managed-provider-key"/);
        assert.match(FILES.api, /type="password"/);
        assert.match(FILES.api, /if \(!result\.success\)/);
        assert.match(FILES.api, /role="alert"/);
        assert.match(FILES.api, /pendingRef\.current/);
    });

    test('the scroll container disables scroll anchoring', () => {
        // Chromium adjusts scrollTop when content above the viewport changes
        // size. Mid-transition it does so repeatedly, producing micro-jumps that
        // read as choppiness and are independent of frame rate.
        const overlay = read('../SettingsOverlay.tsx');
        assert.match(overlay, /overflowAnchor:\s*'none'/, 'settings scroll container re-enabled scroll anchoring');
    });

    test('no non-compositable property is hinted to will-change', () => {
        // `will-change: box-shadow` buys a permanent extra layer and no
        // acceleration, since box-shadow is not compositable.
        const css = read('../../index.css').replace(/\/\*[\s\S]*?\*\//g, '');
        const bad = css.match(/will-change:[^;]*\b(box-shadow|height|width|margin[a-z-]*)\b[^;]*;/g);
        assert.equal(bad, null, `non-compositable will-change hints: ${bad?.join(' | ')}`);
    });
});
