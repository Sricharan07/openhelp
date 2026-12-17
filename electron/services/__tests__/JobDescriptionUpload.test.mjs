// Uploading a job description looks up an optional web-search module that this
// open-source build does not include. That used to report the upload as failed
// after the document had already been saved. No platform branch is involved.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'openhelp jd '));
const inherited = process.env.OPENHELP_TEST_USERDATA;
process.env.OPENHELP_TEST_USERDATA = userData;
const stub = path.join(path.dirname(fileURLToPath(import.meta.url)), '__electron_license_stub.mjs');
const resolve = Module._resolveFilename;
let installed = {};
Module._resolveFilename = function (request, ...rest) {
  if (request === 'electron') return stub;
  const name = path.posix.basename(request);
  if (installed[name]) return installed[name];
  return resolve.call(this, request, ...rest);
};
const built = file => import('../../../dist-electron/' + file);
const { KnowledgeOrchestrator } = await built('premium/electron/knowledge/KnowledgeOrchestrator.js');
const resolver = (await built('electron/services/resolveCompanySearchProvider.js')).default;

after(() => {
  Module._resolveFilename = resolve;
  if (inherited === undefined) delete process.env.OPENHELP_TEST_USERDATA;
  else process.env.OPENHELP_TEST_USERDATA = inherited;
  fs.rmSync(userData, { recursive: true, force: true });
});

const { CredentialsManager } = (await built('electron/services/CredentialsManager.js')).default;
function withKeys(keys) {
  const manager = CredentialsManager.getInstance();
  manager.setOpenHelpApiKey(keys.openhelp ?? '');
  manager.setTavilyApiKey(keys.tavily ?? '');
}

function memoryDb() {
  const documents = new Map();
  return {
    initializeSchema() {}, getAllNodes: () => [], getNodesNeedingReembed: () => [], saveNodes() {},
    getDocumentByType: type => documents.get(type) ?? null,
    deleteDocumentsByType: type => documents.delete(type),
    saveDocument({ type, structuredData }) {
      documents.set(type, { id: 1, structured_data: structuredData });
      return 1;
    },
    getRawDb: () => ({ transaction: run => run }),
  };
}
const jd = path.join(userData, 'job description.txt');
fs.writeFileSync(jd, 'Senior Test Engineer at Example Corp. Requirements: five years of Python and test automation.');
const parsed = { title: 'Senior Test Engineer', company: 'Example Corp', requirements: ['Python'], technologies: ['Python'] };

for (const [name, keys] of [
  ['a pilot invite', { openhelp: 'openhelp_sk_' + 'a'.repeat(43) }],
  ['a Tavily key', { tavily: 'tvly-test' }],
  ['neither', {}],
]) {
  test('a job description uploads with ' + name, async () => {
    withKeys(keys);
    const orchestrator = new KnowledgeOrchestrator(memoryDb());
    orchestrator.setGenerateContentFn(async () => JSON.stringify(parsed));
    orchestrator.setSearchProviderResolver(resolver.resolveCompanySearchProvider);
    const result = await orchestrator.ingestDocument(jd, 'jd');
    assert.deepEqual([result.success, result.error], [true, undefined]);
    assert.equal(orchestrator.activeJD.structured_data.company, 'Example Corp');
  });
}

// Haiku 5.5 sometimes explains itself after the JSON. The whole reply used to be
// thrown away and the document read by the much weaker keyword fallback.
test('a note from the model around the JSON does not lose the document', async () => {
  withKeys({});
  for (const type of ['resume', 'jd']) {
    const orchestrator = new KnowledgeOrchestrator(memoryDb());
    const reply = type === 'jd' ? parsed : { identity: { name: 'Alex Example' }, skills: [], experience: [{ company: 'Northwind', role: 'Engineer' }] };
    orchestrator.setGenerateContentFn(async () => '```json\n' + JSON.stringify(reply, null, 2) + '\n```\n\n**Note:** several bullets repeat, so I kept them as written.');
    assert.equal((await orchestrator.ingestDocument(jd, type)).success, true);
    const { structured_data: saved } = type === 'jd' ? orchestrator.activeJD : orchestrator.activeResume;
    assert.equal(type === 'jd' ? saved.company : saved.identity.name, type === 'jd' ? 'Example Corp' : 'Alex Example');
    assert.equal(saved._extraction_mode, 'llm');
  }
});

test('a search module that is present is used, and one that is broken is not hidden', () => {
  withKeys({ tavily: 'tvly-test' });
  const broken = path.join(userData, 'broken.cjs');
  fs.writeFileSync(broken, 'require("a-dependency-that-is-not-installed");');
  installed = { TavilySearchProvider: broken };
  assert.throws(() => resolver.resolveCompanySearchProvider(), /a-dependency-that-is-not-installed/);
  const working = path.join(userData, 'working.cjs');
  fs.writeFileSync(working, 'exports.TavilySearchProvider = class { constructor(key) { this.key = key; } };');
  installed = { TavilySearchProvider: working };
  assert.equal(resolver.resolveCompanySearchProvider().key, 'tvly-test');
  installed = {};
});
