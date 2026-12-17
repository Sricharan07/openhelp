// General, the mode a new install starts in, never receives the resume or job
// description. Adding one therefore turns on the interview mode that does.
// Nothing here depends on the platform.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { interviewModeToActivate } from '../interviewMode.ts';
import { defaultSourceContractForNewMode, parseModeSourceContract } from '../modeSourceContract.ts';
import { sliceSafeHandleBlock } from './ipcTestUtils.mjs';

const builtin = templateType => ({ id: 'mode_builtin_' + templateType, templateType, isBuiltin: true, isActive: false });
const modes = (activeId, extra = []) => [
  ...['general', 'sales', 'looking-for-work', 'technical-interview'].map(builtin), ...extra,
].map(mode => ({ ...mode, isActive: mode.id === activeId }));
const interview = 'mode_builtin_looking-for-work';

describe('mode after adding a resume or job description', () => {
  test('switches from the built-in General mode, or from no mode', () => {
    assert.equal(interviewModeToActivate(modes('mode_builtin_general'), false), interview);
    assert.equal(interviewModeToActivate(modes(null), false), interview);
  });

  test('keeps any other mode the user chose', () => {
    const own = { id: 'mine', templateType: 'general', isBuiltin: false };
    for (const id of ['mode_builtin_sales', 'mode_builtin_technical-interview', interview]) {
      assert.equal(interviewModeToActivate(modes(id), false), null);
    }
    assert.equal(interviewModeToActivate(modes('mine', [own]), false), null);
  });

  test('never changes the mode during a live meeting', () => {
    assert.equal(interviewModeToActivate(modes('mode_builtin_general'), true), null);
  });

  test('prefers the built-in interview mode over a copy, and copes when neither exists', () => {
    const copy = { id: 'copy', templateType: 'looking-for-work', isBuiltin: false };
    assert.equal(interviewModeToActivate([copy, ...modes(null)], false), interview);
    assert.equal(interviewModeToActivate([copy], false), 'copy');
    assert.equal(interviewModeToActivate([builtin('general')], false), null);
  });

  test('both uploads apply it, and only after the document was saved', () => {
    const source = fs.readFileSync(new URL('../../ipcHandlers.ts', import.meta.url), 'utf8');
    for (const handler of ['profile:upload-resume', 'profile:upload-jd']) {
      const block = sliceSafeHandleBlock(source, handler);
      const saved = block.indexOf('if (result?.success)');
      assert.ok(saved > 0 && block.indexOf('await useInterviewMode()') > saved, handler);
    }
  });
});

describe('personal questions the documents do not cover', () => {
  const stored = (template, change = {}) => {
    const { personalGaps: _, ...before } = defaultSourceContractForNewMode(template);
    return parseModeSourceContract(JSON.stringify({ ...before, ...change })).personalGaps;
  };

  test('interview modes answer from related real experience, in new and existing installs', () => {
    for (const template of ['looking-for-work', 'technical-interview']) {
      assert.equal(defaultSourceContractForNewMode(template).personalGaps, 'bridge');
      assert.equal(stored(template), 'bridge');
    }
  });

  test('other modes, and a choice someone made, stay as they are', () => {
    assert.equal(defaultSourceContractForNewMode('sales').personalGaps, undefined);
    assert.equal(stored('general'), undefined);
    assert.equal(stored('looking-for-work', { personalGaps: 'refuse' }), 'refuse');
    assert.equal(stored('looking-for-work', { origin: 'user_selected', seededForTemplateType: undefined }), undefined);
  });
});
