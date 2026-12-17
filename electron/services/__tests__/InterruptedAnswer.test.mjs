// The connection to the model can drop after the first words of an answer. Those words used
// to be shown as if they were the whole answer ("I haven't manag"). No platform branch is involved.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'openhelp interrupted '));
const inherited = process.env.OPENHELP_TEST_USERDATA;
process.env.OPENHELP_TEST_USERDATA = userData;
const stub = path.join(path.dirname(fileURLToPath(import.meta.url)), '__electron_license_stub.mjs');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === 'electron' ? stub : resolve.call(this, request, ...rest);
};
const built = file => import('../../../dist-electron/electron/' + file);
after(() => {
  Module._resolveFilename = resolve;
  if (inherited === undefined) delete process.env.OPENHELP_TEST_USERDATA;
  else process.env.OPENHELP_TEST_USERDATA = inherited;
  fs.rmSync(userData, { recursive: true, force: true });
});

const { runStreamingVisionFallback, DEFAULT_VISION_FALLBACK_CONFIG } = await built('llm/visionStreamFallback.js');
const { IntelligenceEngine } = await built('IntelligenceEngine.js');
const { SessionTracker } = await built('SessionTracker.js');
const { getModelCapabilities } = await built('llm/modelCapabilities.js');

const provider = (id, open) => ({ id, name: id, isLocal: false, priority: 0, open });
async function drain(stream) {
  let text = '';
  try { for await (const token of stream) text += token; } catch (error) { return { text, error }; }
  return { text };
}

test('a connection that drops after the first words is reported, and no second model adds its own answer', async () => {
  let second = 0;
  const { text, error } = await drain(runStreamingVisionFallback([
    provider('first', async function* () { yield "I haven't manag"; throw new Error('Connection error.'); }),
    provider('second', async function* () { second++; yield 'Another answer.'; }),
  ], DEFAULT_VISION_FALLBACK_CONFIG, new Map()));
  assert.equal(text, "I haven't manag");
  assert.match(error?.message ?? 'nothing was reported', /Connection error/);
  assert.equal(second, 0);
});

test('cancelling an answer part-way is not reported as a failure', async () => {
  const cancel = new AbortController();
  const { error } = await drain(runStreamingVisionFallback([
    provider('first', async function* () { yield 'I have'; cancel.abort(); throw new Error('aborted'); }),
  ], DEFAULT_VISION_FALLBACK_CONFIG, new Map(), {}, cancel.signal));
  assert.equal(error, undefined);
});

const WHOLE = "I haven't managed vendors formally, but I ran the test bench at our contract manufacturer and reviewed their yield every week.";
const CUT = "I haven't managed vendors formally, but I ran the test ben";

function engineWith(attempts) {
  const asked = [];
  const llm = {
    setNegotiationCoachingHandler() {}, getKnowledgeOrchestrator: () => null, getPromptTier: () => 'cloud',
    isUsingOllama: () => false, getCurrentModel: () => 'openhelp', getCurrentProvider: () => 'openhelp', hasOpenHelp: () => true,
    getCapabilities: () => getModelCapabilities('openhelp', false), fitContextForCurrentModel: text => text,
    canUseLocalFallback: () => false, thinkingBudgetForAnswerType: () => 0,
    streamChatWithOutcome(message) {
      const { text, truncated } = attempts[Math.min(asked.length, attempts.length - 1)];
      asked.push(message);
      const outcome = { truncated: false };
      return {
        outcome,
        stream: (async function* () {
          for (const word of text.split(/(?<= )/)) yield word;
          if (truncated) Object.assign(outcome, { truncated: true, reason: 'provider_failed_after_first_token' });
        })(),
      };
    },
  };
  const session = new SessionTracker();
  const engine = new IntelligenceEngine(llm, session);
  const shown = [];
  engine.on('suggested_answer', answer => shown.push(answer));
  session.addTranscript({ speaker: 'interviewer', text: 'Have you managed vendors?', timestamp: Date.now(), final: true });
  return { engine, session, asked, shown };
}
const ask = ({ engine }) => engine.runWhatShouldISay('Have you managed vendors?', 0.9, undefined, { skipCooldown: true });

test('an answer that was cut off is asked for once more, and the whole one replaces it', async () => {
  const run = engineWith([{ text: CUT, truncated: true }, { text: WHOLE }]);
  await ask(run);
  assert.equal(run.asked.length, 2);
  assert.equal(run.asked[1], run.asked[0]);
  assert.equal(run.shown.at(-1), WHOLE);
});

test('when the second try is cut off too, the longer text is kept and nothing more is asked', async () => {
  const run = engineWith([{ text: CUT, truncated: true }, { text: 'I haven', truncated: true }]);
  await ask(run);
  assert.equal(run.asked.length, 2);
  assert.match(run.shown.at(-1), /ran the test ben/);
});

test('a finished answer is asked for once', async () => {
  const run = engineWith([{ text: WHOLE }]);
  await ask(run);
  assert.equal(run.asked.length, 1);
  assert.equal(run.shown.at(-1), WHOLE);
});
