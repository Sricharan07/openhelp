// One interview at a time: every install starts in the interview mode once, the app knows
// which materials it has, and the next interview starts without anything from the last one.
// Runs the real database and its migrations. No platform branch is involved.
import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sliceSafeHandleBlock } from './ipcTestUtils.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'openhelp materials '));
const inherited = process.env.OPENHELP_TEST_USERDATA;
process.env.OPENHELP_TEST_USERDATA = userData;
const resolve = Module._resolveFilename;
const doubles = { electron: '__electron_license_stub.mjs', 'better-sqlite3': '__sqlite_for_tests.cjs' };
Module._resolveFilename = function (request, ...rest) {
  return doubles[request] ? path.join(here, doubles[request]) : resolve.call(this, request, ...rest);
};
const built = file => import('../../../dist-electron/' + file);
after(() => {
  Module._resolveFilename = resolve;
  if (inherited === undefined) delete process.env.OPENHELP_TEST_USERDATA;
  else process.env.OPENHELP_TEST_USERDATA = inherited;
  fs.rmSync(userData, { recursive: true, force: true });
});

const { ModesManager } = await built('electron/services/ModesManager.js');
const { SettingsManager } = await built('electron/services/SettingsManager.js');
const { readInterviewMaterials } = await built('electron/services/interviewMaterials.js');
const { KnowledgeOrchestrator } = await built('premium/electron/knowledge/KnowledgeOrchestrator.js');

const modes = ModesManager.getInstance();
const id = template => modes.getModes().find(mode => mode.templateType === template).id;
const active = () => modes.getActiveMode()?.templateType ?? null;

/** Start the app again. `older` is an install from before the interview mode was the default. */
function relaunch({ older = false } = {}) {
  if (older) SettingsManager.getInstance().set('interviewModeSet', undefined);
  ModesManager._resetBuiltinLatchForTest();
  ModesManager.getInstance();
}

describe('the interview mode is on from the first launch of this version', () => {
  test('a new install starts in it', () => assert.equal(active(), 'looking-for-work'));

  for (const before of ['general', 'sales', null]) {
    test(`an existing install with ${before ?? 'no'} mode on moves to it, once`, () => {
      modes.setActiveMode(before && id(before));
      relaunch({ older: true });
      assert.equal(active(), 'looking-for-work');

      modes.setActiveMode(id('sales'));
      relaunch();
      assert.equal(active(), 'sales', 'a mode the user picks afterwards stays');
    });
  }
});

describe('which materials this interview has', () => {
  const profile = {
    activeResume: { identity: { name: 'Priya Shah' } },
    activeJD: { title: 'QA Engineer', company: 'Acme' },
  };
  const read = (data, list = modes) => readInterviewMaterials(data, list);
  beforeEach(() => modes.setActiveMode(id('looking-for-work')));

  test('nothing was added yet', () => {
    assert.deepEqual(read(null), { modeId: id('looking-for-work'), resume: null, job: null, documents: [] });
  });

  test('names the resume and the job, also when a name could not be read from the file', () => {
    const { resume, job } = read(profile);
    assert.deepEqual([resume, job], ['Priya Shah', 'QA Engineer, Acme']);
    const unnamed = read({ activeResume: { identity: {} }, activeJD: {} });
    assert.deepEqual([unnamed.resume, unnamed.job], ['', '']);
  });

  test('documents are the ones answers use: the interview mode in use, or the built-in one', () => {
    const notes = modes.addReferenceFile({ modeId: id('looking-for-work'), fileName: 'Notes.md', content: 'Notes.' });
    const deck = modes.addReferenceFile({ modeId: id('sales'), fileName: 'Deck.md', content: 'Deck.' });
    const names = () => read(null).documents.map(file => file.fileName);
    assert.deepEqual(names(), ['Notes.md']);
    modes.setActiveMode(id('sales'));
    assert.deepEqual(names(), ['Notes.md']);
    modes.setActiveMode(id('technical-interview'));
    assert.equal(read(null).modeId, id('technical-interview'));
    assert.deepEqual(names(), []);
    modes.deleteReferenceFile(notes.id);
    modes.deleteReferenceFile(deck.id);
  });
});

describe('starting the next interview', () => {
  const source = fs.readFileSync(new URL('../../ipcHandlers.ts', import.meta.url), 'utf8');
  const block = sliceSafeHandleBlock(source, 'interview:next');

  test('is refused while a session is on or a file is still being read', () => {
    const removal = block.indexOf('deleteProfileDocument(');
    for (const guard of ['getIsMeetingActive()', 'isIngesting']) {
      assert.ok(block.indexOf(guard) > 0 && block.indexOf(guard) < removal, guard);
    }
  });

  test('removes the job and the documents, the resume only when asked, and forgets the conversation', () => {
    assert.match(block, /deleteProfileDocument\('jd'\)/);
    assert.match(block, /if \(!keepResume\) deleteProfileDocument\('resume'\)/);
    assert.match(block, /deleteReferenceFile\(/);
    // activateMode clears the session, chat memory and follow-up state before it sets the mode.
    assert.ok(block.indexOf('await activateMode(') > block.indexOf('deleteReferenceFile('));
  });

  test('a cover letter or salary script written for one job is never reused for the next', async () => {
    const documents = new Map([
      ['resume', { structured_data: { identity: { name: 'Priya Shah' }, experience: [{ role: 'Tester', company: 'Initech' }] } }],
      ['jd', { structured_data: { title: 'QA Engineer', company: 'Acme' } }],
    ]);
    const orchestrator = new KnowledgeOrchestrator({
      initializeSchema() {}, getAllNodes: () => [], getNodesNeedingReembed: () => [],
      getDocumentByType: type => documents.get(type) ?? null,
      deleteDocumentsByType: type => documents.delete(type),
      getSalaryEstimate: () => null, deleteSalaryEstimate() {},
    });
    orchestrator.setGenerateContentFn(async ([{ text }]) => (text.includes('Acme') ? 'for Acme' : 'for nobody'));
    await orchestrator.generateCoverLetterOnDemand();
    await orchestrator.generateNegotiationScriptOnDemand();
    assert.equal(orchestrator.getCoverLetter(), 'for Acme');
    assert.ok(orchestrator.getNegotiationScript());

    orchestrator.deleteDocumentsByType('jd');
    assert.equal(orchestrator.getCoverLetter(), null);
    assert.equal(orchestrator.getNegotiationScript(), null);
  });
});
