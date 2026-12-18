// What the desktop app tells the pilot gateway about each request. The gateway
// puts live answers first, so anything mislabelled here either delays an answer
// or lets background work compete with one. There is no platform branch in this
// path: one run covers macOS and Windows.
import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'openhelp-gateway-'));
const saved = Object.fromEntries(['OPENHELP_TEST_USERDATA', 'OPENHELP_API_URL'].map(name => [name, process.env[name]]));
process.env.OPENHELP_TEST_USERDATA = userData;
process.env.OPENHELP_API_URL = 'http://127.0.0.1:9';
const stub = path.join(path.dirname(fileURLToPath(import.meta.url)), '__electron_license_stub.mjs');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === 'electron' ? stub : resolve.call(this, request, ...rest);
};
const { LLMHelper } = await import('../../../dist-electron/electron/LLMHelper.js');
const { RecapLLM } = await import('../../../dist-electron/electron/llm/RecapLLM.js');

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;
after(() => {
  globalThis.fetch = realFetch;
  AbortSignal.timeout = realTimeout;
  Module._resolveFilename = resolve;
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  fs.rmSync(userData, { recursive: true, force: true });
});

let sent, waits, reply;
beforeEach(() => {
  sent = [];
  waits = [];
  reply = '{"sessionSummary":"ok"}';
  AbortSignal.timeout = ms => { waits.push(ms); return new AbortController().signal; };
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'http://127.0.0.1:9/v1/chat');
    const body = JSON.parse(options.body);
    sent.push(body);
    return body.stream
      ? new Response('data: ' + JSON.stringify({ model: 'test', delta: reply }) + '\n\ndata: [DONE]\n\n')
      : Response.json({ model: 'test', content: reply });
  };
});

function pilotHelper() {
  const helper = new LLMHelper();
  helper.setOpenHelpKey('openhelp_sk_' + 'a'.repeat(43));
  helper.setModel('openhelp');
  return helper;
}
const state = {
  latestInterviewerTurn: '', latestCandidateTurn: '', sessionSummary: '', currentGoal: '', assumptions: [],
  decisions: [], unresolvedQuestions: [], designNodes: [], codeArtifact: null,
};

describe('requests to the pilot gateway say whether someone is waiting', () => {
  test('a typed or live question is not labelled, so the gateway treats it as an answer', async () => {
    let text = '';
    for await (const chunk of pilotHelper().streamChat('What is a mutex?', undefined, undefined, 'Answer.', true, true)) text += chunk;
    assert.equal(text, reply);
    assert.equal(sent.length, 1);
    assert.equal('purpose' in sent[0], false);
  });

  // Haiku follows the last thing it reads. The app's own Claude calls repeat the
  // turn's rules there (turnReminder.ts), so the same model needs them here too.
  test('the rules of the turn are repeated after the question, as for a direct Claude key', async () => {
    const rules = '<voice_contract>Speak plainly.</voice_contract>';
    for await (const _ of pilotHelper().streamChat('What is a mutex?', undefined, undefined, 'Base. ' + rules + ' More.', true, true));
    const { content } = sent[0].messages[0];
    assert.ok(content.includes('What is a mutex?'));
    assert.ok(content.endsWith('<current_task>\n' + rules + '\n</current_task>'), content.slice(-200));
    await pilotHelper().generateWithOpenHelp('Hello', 'Base. ' + rules);
    assert.ok(sent[1].messages[0].content.endsWith(rules + '\n</current_task>'));
  });

  // Haiku 5.5 reads up to 2576 px. Anything smaller blurs code in a screenshot.
  test('screenshots keep all the detail the model can read', async () => {
    const shot = path.join(userData, 'shot.png');
    await sharp({ create: { width: 3024, height: 1964, channels: 3, background: '#fff' } }).png().toFile(shot);
    const helper = pilotHelper();
    for await (const _ of helper.streamChat('What is this?', [shot], undefined, 'Answer.', true, true));
    await helper.generateWithOpenHelp('What is this?', 'Answer.', [shot]);
    assert.equal(sent.length, 2);
    for (const { images } of sent) {
      assert.deepEqual(images.map(image => image.mime_type), ['image/jpeg']);
      assert.equal((await sharp(Buffer.from(images[0].data, 'base64')).metadata()).width, 2576);
    }
  });

  test('several large screenshots are reduced to fit the 4 MB the gateway takes', async () => {
    const shot = path.join(userData, 'busy.png');
    await sharp({ create: { width: 3024, height: 1964, channels: 3, background: '#fff', noise: { type: 'gaussian', mean: 128, sigma: 12 } } })
      .png().toFile(shot);
    await pilotHelper().generateWithOpenHelp('What are these?', 'Answer.', [shot, shot, shot, shot]);
    const { images } = sent[0];
    assert.equal(images.length, 4);
    assert.ok(JSON.stringify(sent[0]).length < 4 * 1024 * 1024, String(JSON.stringify(sent[0]).length));
    assert.equal((await sharp(Buffer.from(images[0].data, 'base64')).metadata()).width, 1920);
  });

  test('a recap the user asked for is not labelled either', async () => {
    assert.ok(await new RecapLLM(pilotHelper()).generate('Interviewer: hello'));
    assert.equal('purpose' in sent[0], false);
  });

  for (const fast of [false, true]) {
    test('automatic live-session memory is background work' + (fast ? ' in fast mode' : ''), async () => {
      const helper = pilotHelper();
      helper.setGroqFastTextMode(fast);
      assert.ok(await new RecapLLM(helper).generateLiveSessionState('Interviewer: hello', state));
      assert.equal(sent.length, 1);
      assert.equal(sent[0].purpose, 'background');
    });
  }

  test('automatic history compaction is background work', async () => {
    assert.ok(await new RecapLLM(pilotHelper()).generate('Interviewer: hello', { requireCompleteInput: true }));
    assert.equal(sent[0].purpose, 'background');
  });
});

// Someone who picked OpenHelp and also has a Gemini key used to get Gemini's answers: always for a
// question with a screenshot, which is every automatic one, and for text once Gemini had been faster.
describe('the model someone picked answers, even when another provider has been faster', () => {
  for (const [kind, image] of [['with a screenshot', true], ['without one', false]]) {
    test('a question ' + kind, async () => {
      const helper = new LLMHelper('gemini-key');
      helper.setOpenHelpKey('openhelp_sk_' + 'a'.repeat(43));
      helper.setModel('openhelp');
      const gemini = [];
      helper.streamWithGeminiModel = async function* (_text, model) { gemini.push(model); yield 'from Gemini'; };
      for (const health of [helper.visionHealth, helper.textHealth]) {
        for (const [id, ttftEma] of [['openhelp', 2000], ['gemini_flash_lite', 100], ['gemini_flash', 100]]) {
          health.set(id, { openUntil: 0, consecutiveFails: 0, ttftEma });
        }
      }
      const shot = path.join(userData, 'small.png');
      await sharp({ create: { width: 64, height: 64, channels: 3, background: '#fff' } }).png().toFile(shot);
      let text = '';
      for await (const chunk of helper.streamChat('What is a mutex?', image ? [shot] : undefined, undefined, 'Answer.', true, true)) text += chunk;
      assert.deepEqual(gemini, []);
      assert.equal(text, reply);
      assert.equal(sent.length, 1);
    });
  }
});

describe('long replies that nobody is waiting on get time to finish', () => {
  // The gateway sends nothing until a non-streamed reply is complete, and allows
  // 120 seconds for these. The app used to hang up after 8.
  test('resume and job description parsing', async () => {
    const helper = pilotHelper();
    helper.setGroqFastTextMode(true);
    assert.equal(await helper.generateContentStructured('Extract this resume'), reply);
    assert.equal(sent[0].purpose, 'extraction');
    assert.equal('fast_mode' in sent[0], false);
    assert.ok(Math.min(...waits) > 120_000, 'waited only ' + waits);
  });

  test('meeting notes', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let finish;
    const answer = globalThis.fetch;
    globalThis.fetch = async (...args) => { await new Promise(done => { finish = done; }); return answer(...args); };
    reply = 'Notes from the meeting.';
    const notes = pilotHelper().generateMeetingSummary('Summarize.', 'Interviewer: hello');
    while (!finish) await new Promise(setImmediate);
    t.mock.timers.tick(60_000);
    await new Promise(setImmediate);
    finish();
    assert.equal(await notes, reply);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].purpose, 'extraction');
    assert.ok(Math.min(...waits) > 120_000, 'waited only ' + waits);
  });

  test('a short structured call that asked to be fast still gives up quickly', async () => {
    await pilotHelper().generateContentStructured('Classify this page', { preferFast: true });
    assert.equal(sent[0].purpose, 'extraction');
    assert.deepEqual(waits, [8000]);
  });

  test('a non-streamed answer still gives up quickly', async () => {
    await pilotHelper().chatWithGemini('What is a mutex?', undefined, undefined, true);
    assert.equal('purpose' in sent[0], false);
    assert.deepEqual(waits, [8000]);
  });
});

// Answers are cancelled all the time: a newer question, a button press over an automatic answer,
// a timeout, a new session. Five unhandled rejections within a minute make the app quit, so
// closing a cancelled stream must not leave one behind.
describe('a cancelled answer stream', () => {
  test('ends without an unhandled promise rejection', async () => {
    const rejections = [];
    const onRejection = reason => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      globalThis.fetch = async (_url, options) => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ model: 'test', delta: 'The first words' }) + '\n\n'));
          // Like a real connection, the body stays open until the request is aborted.
          options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true });
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
      const cancel = new AbortController();
      const stream = pilotHelper().streamWithOpenHelp('What is a mutex?', 'Answer.', undefined, cancel.signal);
      assert.equal((await stream.next()).value, 'The first words');
      cancel.abort();
      assert.equal((await stream.next()).done, true);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.deepEqual(rejections.map(String), []);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});
