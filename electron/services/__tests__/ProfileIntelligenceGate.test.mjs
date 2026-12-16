import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { sliceSafeHandleBlock } from './ipcTestUtils.mjs';

const source = fs.readFileSync(new URL('../../ipcHandlers.ts', import.meta.url), 'utf8');
const handlers = [
  'profile:upload-resume', 'profile:upload-jd', 'profile:set-mode',
  'profile:research-company', 'profile:generate-negotiation', 'profile:generate-cover-letter',
  'knowledge:export-profile-pack', 'knowledge:list-profile-packs', 'knowledge:get-profile-pack',
  'roleInsight:analyse', 'roleInsight:apply-correction', 'roleInsight:answer-clarification',
  'roleInsight:save-to-profile', 'roleInsight:paste-jd', 'roleInsight:import-jd-url',
  'modes:create', 'modes:generate-from-brief', 'modes:update', 'modes:build-user-source-contract',
  'modes:delete', 'modes:set-active', 'modes:upload-reference-file', 'modes:delete-reference-file',
  'knowledge:regenerate-pack', 'knowledge:export-pack', 'knowledge:edit-card',
  'knowledge:approve-card', 'knowledge:reject-card', 'knowledge:restore-card-version',
  'modes:add-note-section', 'modes:update-note-section', 'modes:delete-note-section',
  'modes:remove-all-note-sections',
];

describe('Included desktop features are independent of paid entitlement', () => {
  for (const handler of handlers) {
    test(handler + ' has no app-license or trial gate', () => {
      const block = sliceSafeHandleBlock(source, handler);
      assert.ok(block.length > 0);
      assert.doesNotMatch(block, /isProOrTrialActive|LicenseManager|pro_required|Pro license required/);
    });
  }

  test('uploads still require an explicitly selected, unexpired file path', () => {
    for (const handler of ['profile:upload-resume', 'profile:upload-jd']) {
      const block = sliceSafeHandleBlock(source, handler);
      assert.ok(block.indexOf('consumeSelectedProfilePath') < block.indexOf('ingestDocument'));
      assert.match(block, /Please re-select/);
    }
  });

  test('missing knowledge engine still reports safe defaults', () => {
    assert.match(sliceSafeHandleBlock(source, 'profile:get-status'), /hasProfile: false/);
  });

  test('payment changes never clear local modes or profile context', () => {
    assert.doesNotMatch(source, /clearActiveModeOnLicenseLoss|isProOrTrialActive/);
    for (const handler of ['license:deactivate', 'set-openhelp-api-key', 'trial:end-byok', 'trial:wipe-profile-data']) {
      assert.doesNotMatch(sliceSafeHandleBlock(source, handler), /setKnowledgeMode\(false\)|DELETE FROM|deleteAllProfilePacks|deleteDocumentsByType|setActiveMode\(null\)/);
    }
  });

  test('provider authentication is not replaced by a fake license', () => {
    const license = fs.readFileSync(new URL('../../../premium/electron/services/LicenseManager.ts', import.meta.url), 'utf8');
    assert.match(license, /openHelpOrigin\(\)\}\/v1\/pro\/verify/);
    assert.ok(sliceSafeHandleBlock(source, 'get-openhelp-usage').includes("if (!key) return { ok: false, error: 'no_key' }"));
    assert.match(sliceSafeHandleBlock(source, 'trial:start'), /ok: false, error: "managed_trials_disabled"/);
  });
});

describe('Local profile storage remains available', () => {
  const db = fs.readFileSync(new URL('../../db/DatabaseManager.ts', import.meta.url), 'utf8');
  for (const table of ['user_profile', 'resume_nodes']) {
    test(table, () => assert.ok(db.includes('CREATE TABLE IF NOT EXISTS ' + table)));
  }
});
