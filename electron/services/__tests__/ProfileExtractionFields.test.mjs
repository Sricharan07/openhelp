// The model that reads an uploaded résumé or job description only knows the field names the
// request gives it. Told just "experience", it returned start/end, the app looked for
// start_date/end_date, and every job lost its dates: asked why they were leaving their
// current job, the candidate talked about one they left years ago. No platform branch.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openhelp fields '));
const inherited = process.env.OPENHELP_TEST_USERDATA;
process.env.OPENHELP_TEST_USERDATA = dir;
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === 'electron' ? path.join(path.dirname(fileURLToPath(import.meta.url)), '__electron_license_stub.mjs') : resolve.call(this, request, ...rest);
};
after(() => {
  Module._resolveFilename = resolve;
  if (inherited === undefined) delete process.env.OPENHELP_TEST_USERDATA; else process.env.OPENHELP_TEST_USERDATA = inherited;
  fs.rmSync(dir, { recursive: true, force: true });
});
const { KnowledgeOrchestrator } = await import('../../../dist-electron/premium/electron/knowledge/KnowledgeOrchestrator.js');
const { renderProfileSections } = await import('../../../dist-electron/electron/context-intelligence/retrieval/profile-retrieval-port.js');

const request = async (type) => {
  const file = path.join(dir, `${type}.txt`);
  fs.writeFileSync(file, 'Senior Test Engineer at Example Corp, 2022 to Present. Python.');
  const documents = new Map(); let sent = '';
  const orchestrator = new KnowledgeOrchestrator({
    initializeSchema() {}, getAllNodes: () => [], getNodesNeedingReembed: () => [], saveNodes() {}, getRawDb: () => ({ transaction: run => run }),
    getDocumentByType: t => documents.get(t) ?? null, deleteDocumentsByType: t => documents.delete(t),
    saveDocument: ({ type: t, structuredData }) => { documents.set(t, { id: 1, structured_data: structuredData }); return 1; },
  });
  orchestrator.setGenerateContentFn(async ([{ text }]) => { sent ||= text; return '{}'; });
  await orchestrator.ingestDocument(file, type);
  return sent.split('\n\n')[0];
};

/** Every field name the app reads when it turns a stored profile into text. */
const fieldsRead = (kind, lists) => {
  const read = new Set();
  const record = (shape) => new Proxy(shape, {
    get(target, key) { if (typeof key === 'string' && !(key in Object.prototype)) read.add(key); return target[key]; },
    has: () => true,
  });
  renderProfileSections(kind, record(Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v === Object ? record({}) : [record({})]]))));
  return [...read].filter((k) => !['skills_flat', 'toJSON'].includes(k));
};

for (const [type, kind, lists] of [
  ['resume', 'resume', { identity: Object, experience: Array, projects: Array, education: Array, achievements: Array, leadership: Array }],
  ['jd', 'jd', {}],
]) test(`the ${type} request names every field the app reads`, async () => {
  const sent = await request(type), read = fieldsRead(kind, lists);
  assert.ok(read.length > 10, String(read));
  assert.deepEqual(read.filter((field) => !new RegExp(`\\b${field}\\b`).test(sent)), []);
});
