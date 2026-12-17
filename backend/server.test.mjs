import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { openLedger } from './ledger.mjs';
import { createGateway } from './server.mjs';

test('usage caps hold across keys and after denied reservations', () => {
  const ledger = openLedger(':memory:', { INVITE_CHATS: 1, TOTAL_CHATS: 2, TOTAL_AUDIO_MINUTES: 1 });
  try {
    const a = ledger.issue(), b = ledger.issue(), c = ledger.issue();
    assert.equal(ledger.reserve(a.id, 'ai'), true);
    assert.equal(ledger.reserve(a.id, 'ai'), false);
    assert.equal(ledger.reserve(b.id, 'ai'), true);
    assert.equal(ledger.reserve(c.id, 'ai'), false);
    for (let i = 0; i < 4; i++) assert.ok(ledger.reserve(b.id, 'seconds'));
    assert.equal(ledger.reserve(a.id, 'seconds'), false);
    assert.equal(ledger.usage(b.id).quota.transcription.remaining, 0);
    ledger.revoke(a.id);
    assert.equal(ledger.authenticate(a.key), null);
    assert.equal(ledger.reserve(a.id, 'ai'), false);
  } finally { ledger.close(); }
});

test('background work leaves the last fifth of either chat quota for answers', () => {
  const ledger = openLedger(':memory:', { INVITE_CHATS: 5, TOTAL_CHATS: 10 });
  try {
    const a = ledger.issue(), b = ledger.issue();
    for (let i = 0; i < 4; i++) assert.equal(ledger.reserve(a.id, 'ai', { background: true }), true);
    assert.equal(ledger.reserve(a.id, 'ai', { background: true }), false);
    assert.equal(ledger.reserve(a.id, 'ai'), true);
    for (let i = 0; i < 3; i++) assert.equal(ledger.reserve(b.id, 'ai', { background: true }), true);
    assert.equal(ledger.reserve(b.id, 'ai', { background: true }), false, 'the shared total is at 80%');
    assert.equal(ledger.reserve(b.id, 'ai'), true);
  } finally { ledger.close(); }
});

test('nothing is capped unless the operator sets a quota', () => {
  const ledger = openLedger(':memory:', {});
  try {
    const [a, b] = [ledger.issue(), ledger.issue({ chats: 1 })];
    for (let i = 0; i < 1001; i++) assert.equal(ledger.reserve(a.id, 'ai', { background: i % 2 === 0 }), true);
    for (let i = 0; i < 2401; i++) assert.equal(ledger.reserve(a.id, 'seconds'), true);
    // JSON has no Infinity. The app shows its quota warning only for a limit above 0.
    const { ai, transcription } = ledger.usage(a.id).quota;
    assert.deepEqual(ai, { used: 1001, limit: null, remaining: null });
    assert.deepEqual(transcription, { used: 2401 * 15, limit: null, remaining: null });
    assert.equal(ledger.reserve(b.id, 'ai'), true);
    assert.equal(ledger.reserve(b.id, 'ai'), false, 'a quota on one invite still applies');
  } finally { ledger.close(); }
});

test('one invite can have its own quotas, changed or cleared while the server runs', () => {
  const ledger = openLedger(':memory:', { INVITE_CHATS: 1, INVITE_AUDIO_MINUTES: 1 });
  try {
    const a = ledger.issue({ chats: 3 }), b = ledger.issue();
    assert.equal(ledger.usage(a.id).quota.ai.limit, 3);
    assert.equal(ledger.usage(a.id).quota.transcription.limit, 60, 'an unset quota keeps the default');
    assert.equal(ledger.reserve(b.id, 'ai'), true);
    assert.equal(ledger.reserve(b.id, 'ai'), false);
    assert.equal(ledger.setLimits(b.id, { chats: 2, audioMinutes: 10 }), true);
    assert.equal(ledger.reserve(b.id, 'ai'), true);
    assert.equal(ledger.usage(b.id).quota.transcription.limit, 600);
    assert.equal(ledger.setLimits(b.id, { chats: null }), true);
    assert.equal(ledger.reserve(b.id, 'ai'), false, 'back on the default of 1');
    assert.equal(ledger.usage(b.id).quota.transcription.limit, 600, 'only the named quota changes');
    assert.equal(ledger.setLimits(999, { chats: 2 }), false);
    for (const chats of [0, -1, 1.5, 'lots', 1_000_001]) {
      assert.throws(() => ledger.setLimits(b.id, { chats }), /Invalid usage limit/);
      assert.throws(() => ledger.issue({ chats }), /Invalid usage limit/);
    }
  } finally { ledger.close(); }
});

test('a ledger created before per-invite quotas keeps its invites and usage', t => {
  const dir = mkdtempSync(join(tmpdir(), 'openhelp ledger '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'openhelp.db');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE invites (id INTEGER PRIMARY KEY, hash TEXT UNIQUE NOT NULL,
      created TEXT DEFAULT CURRENT_TIMESTAMP, revoked INTEGER DEFAULT 0);
    CREATE TABLE usage (invite INTEGER NOT NULL REFERENCES invites(id), month TEXT NOT NULL,
      ai INTEGER DEFAULT 0, seconds INTEGER DEFAULT 0, PRIMARY KEY(invite, month));
    INSERT INTO invites (id, hash) VALUES (7, 'old');
  `);
  old.prepare('INSERT INTO usage VALUES (7, ?, 12, 45)').run(new Date().toISOString().slice(0, 7));
  old.close();
  for (let start = 0; start < 2; start++) {
    const ledger = openLedger(file, { INVITE_CHATS: 20 });
    assert.deepEqual(ledger.usage(7).quota.ai, { used: 12, limit: 20, remaining: 8 });
    ledger.close();
  }
});

async function pilot(t, { chat, transcribe, env = {} } = {}) {
  const ledger = openLedger(':memory:', env);
  const invite = ledger.issue();
  const provider = {
    model: () => 'mock',
    chat: chat ?? (async function* ({ text }) { yield 'reply '; yield text; }),
    transcribe: transcribe ?? (async function* (config, audio) {
      yield { status: 'connected', provider: 'mock' };
      for await (const frame of audio) yield { text: config.channel + ':' + frame.length, is_final: true };
    }),
  };
  const server = createGateway({ ledger, provider });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); ledger.close(); });
  const host = '127.0.0.1:' + server.address().port;
  function call(path, body, headers = { 'x-openhelp-key': invite.key }, signal) {
    return fetch('http://' + host + path, {
      headers: { ...headers, 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body), signal,
    });
  }
  return { ledger, invite, call, host };
}

test('desktop authentication, JSON, server-sent events, accounting, revocation', async t => {
  const { ledger, invite, call } = await pilot(t);
  const body = { messages: [{ role: 'user', content: 'hello' }] };
  assert.equal((await call('/healthz', undefined, {})).status, 200);
  assert.equal((await call('/v1/chat', body, { 'x-openhelp-local-test': 'mock' })).status, 401);
  assert.equal((await call('/v1/chat', { ...body, images: [{}] })).status, 400);
  const auth = { Authorization: 'Bearer ' + invite.key };
  assert.equal((await (await call('/v1/pro/verify', {}, auth)).json()).has_pro, true);
  assert.deepEqual(await (await call('/v1/chat', body)).json(), { content: 'reply hello', model: 'mock' });
  const stream = await call('/v1/chat', { ...body, stream: true });
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  assert.equal(await stream.text(), 'data: {"model":"mock","delta":"reply "}\n\ndata: {"model":"mock","delta":"hello"}\n\ndata: [DONE]\n\n');
  const usage = await (await call('/v1/usage')).json();
  assert.equal(usage.quota.ai.used, 2);
  ledger.revoke(invite.id);
  assert.equal((await call('/v1/chat', body)).status, 401);
  assert.equal((await call('/v1/pro/verify', {}, auth)).status, 401);
});

// A provider whose replies finish only when the test says so.
function heldProvider() {
  const running = new Map();
  return {
    running,
    async *chat({ text }, signal) {
      await new Promise((resolve, reject) => {
        running.set(text, resolve);
        signal.addEventListener('abort', () => { running.delete(text); reject(signal.reason); }, { once: true });
      });
      running.delete(text);
      yield 'done ' + text;
    },
    async started(text) {
      for (let i = 0; i < 200 && !running.has(text); i++) await sleep(5);
      assert.ok(running.has(text), text + ' reached the provider');
    },
  };
}
const ask = (content, purpose) => ({ messages: [{ role: 'user', content }], purpose });

test('an answer does not wait for background work from the same person', async t => {
  const held = heldProvider();
  const { call } = await pilot(t, held);
  for (const purpose of ['background', 'extraction']) {
    const slow = call('/v1/chat', ask(purpose, purpose));
    await held.started(purpose);
    const answer = call('/v1/chat', ask('question'));
    await held.started('question');
    held.running.get('question')();
    assert.equal((await answer).status, 200);
    held.running.get(purpose)();
    assert.deepEqual(await (await slow).json(), { model: 'mock', content: 'done ' + purpose });
  }
});

test('when one person is at capacity an answer replaces their oldest background request', async t => {
  const held = heldProvider();
  const { call } = await pilot(t, held);
  const work = [];
  for (const name of ['b1', 'b2', 'b3', 'b4']) {
    work.push(call('/v1/chat', ask(name, 'background')));
    await held.started(name);
  }
  const refused = await call('/v1/chat', ask('b5', 'background'));
  assert.equal(refused.status, 429, 'background never replaces anything');
  assert.equal((await refused.json()).error, 'busy');
  const answer = call('/v1/chat', ask('question'));
  await held.started('question');
  const replaced = await work[0];
  assert.equal(replaced.status, 429);
  assert.equal((await replaced.json()).error, 'busy');
  assert.deepEqual([...held.running.keys()], ['b2', 'b3', 'b4', 'question']);
  for (const finish of [...held.running.values()]) finish();
  assert.equal((await answer).status, 200);
  for (const other of work.slice(1)) assert.equal((await other).status, 200);
});

test('a running answer is never interrupted, and a full set of answers refuses the next', async t => {
  const held = heldProvider();
  const { call } = await pilot(t, held);
  const answers = [];
  for (const name of ['a1', 'a2', 'a3', 'a4']) {
    answers.push(call('/v1/chat', ask(name)));
    await held.started(name);
  }
  assert.equal((await call('/v1/chat', ask('a5'))).status, 429);
  assert.equal((await call('/v1/chat', ask('b1', 'background'))).status, 429);
  for (const finish of [...held.running.values()]) finish();
  for (const answer of answers) assert.equal((await answer).status, 200);
});

test('a busy gateway makes room for another person by stopping background work', async t => {
  const held = heldProvider();
  const { call, ledger } = await pilot(t, held);
  const headers = () => ({ 'x-openhelp-key': ledger.issue().key });
  const [second, third] = [headers(), headers()];
  const work = [];
  for (const [who, own] of [[undefined, 'first'], [second, 'second']]) {
    for (let i = 0; i < 4; i++) {
      work.push(call('/v1/chat', ask(own + i, 'background'), who));
      await held.started(own + i);
    }
  }
  const answer = call('/v1/chat', ask('question'), third);
  await held.started('question');
  assert.equal((await work[0]).status, 429);
  for (const finish of [...held.running.values()]) finish();
  assert.equal((await answer).status, 200);
  await Promise.all(work);
});

test('a refused answer does not stop background work', async t => {
  const held = heldProvider();
  const { call, ledger, invite } = await pilot(t, { ...held, env: { INVITE_CHATS: 5 } });
  const work = [];
  for (const name of ['b1', 'b2', 'b3', 'b4']) {
    work.push(call('/v1/chat', ask(name, 'background')));
    await held.started(name);
  }
  ledger.reserve(invite.id, 'ai');
  const refused = await call('/v1/chat', ask('question'));
  assert.equal((await refused.json()).error, 'ai_quota_exceeded');
  assert.equal(held.running.size, 4);
  for (const finish of [...held.running.values()]) finish();
  for (const other of work) assert.equal((await other).status, 200);
});

test('a question the user moved on from frees its place at once', async t => {
  const held = heldProvider();
  // A provider that is slow to notice the cancellation must not hold the slot.
  const { call } = await pilot(t, { chat: async function* (input, signal) {
    try { yield* held.chat(input, signal); } finally { if (signal.aborted) await sleep(1000); }
  } });
  const cancel = new AbortController();
  const old = [];
  for (const name of ['a1', 'a2', 'a3', 'a4']) {
    old.push(call('/v1/chat', { ...ask(name), stream: true }, undefined, cancel.signal).then(r => r.text()).catch(() => {}));
    await held.started(name);
  }
  cancel.abort();
  await Promise.all(old);
  await sleep(50);
  const answer = call('/v1/chat', ask('question'));
  await held.started('question');
  held.running.get('question')();
  assert.equal((await answer).status, 200);
});

test('mic and system audio use separate slots and reject duplicate channels and bad keys', async t => {
  const { invite, host, ledger } = await pilot(t);
  const read = async ws => JSON.parse((await once(ws, 'message'))[0]);
  async function connect(channel, key = invite.key) {
    const ws = new WebSocket('ws://' + host + '/v1/transcribe');
    t.after(() => ws.terminate());
    await once(ws, 'open');
    ws.send(JSON.stringify({ key, channel, audio_channels: 1, sample_rate: 16000, language: 'en-US' }));
    return [ws, await read(ws)];
  }
  assert.equal((await connect('mic', 'fake'))[1].error, 'invalid_key_format');
  const [mic, ack] = await connect('mic');
  assert.equal(ack.status, 'connected');
  assert.equal((await connect('mic'))[1].error, 'channel_busy');
  const [system, ready] = await connect('system');
  assert.equal(ready.status, 'connected');
  for (const [socket, expected] of [[mic, 'mic'], [system, 'system']]) {
    socket.send(Buffer.alloc(3200));
    assert.deepEqual(await read(socket), { text: expected + ':3200', is_final: true });
  }
  assert.equal(ledger.usage(invite.id).quota.transcription.used, 30);
  mic.send('not pcm');
  assert.equal((await read(mic)).error, 'invalid_audio');
});

test('speech terms and pace reach the speech service, and bad or missing values are harmless', async t => {
  const seen = [];
  const { invite, host } = await pilot(t, { transcribe: async function* (params) {
    seen.push([params.keyterms, params.silence]);
    yield { status: 'connected' };
  } });
  const long = 'x'.repeat(21);
  const many = Array.from({ length: 60 }, (_, i) => 'term ' + i);
  for (const extra of [
    {}, // v0.1.0 sends neither
    { keyterms: ['CAN bus', '', long, 7, null, 'ROS 2'], silence: 1 },
    { keyterms: many, silence: 0.45 },
    { keyterms: 'CAN bus', silence: '0&x=1' },
    { silence: 99 }, { silence: -1 },
  ]) {
    const ws = new WebSocket('ws://' + host + '/v1/transcribe');
    t.after(() => ws.terminate());
    await once(ws, 'open');
    ws.send(JSON.stringify({ key: invite.key, channel: 'mic', audio_channels: 1, sample_rate: 16000, language: 'en-US', ...extra }));
    const closed = once(ws, 'close');
    assert.equal(JSON.parse((await once(ws, 'message'))[0]).status, 'connected');
    await closed;
  }
  assert.deepEqual(seen, [
    [[], 0.75], [['CAN bus', 'ROS 2'], 1], [many.slice(0, 50), 0.45], [[], 0.75], [[], 0.75], [[], 0.75],
  ]);
});

test('a long interview transcript is accepted', async t => {
  const { call } = await pilot(t);
  const ask = length => call('/v1/chat', { messages: [{ role: 'user', content: 'x'.repeat(length) }] });
  assert.equal((await ask(400_000)).status, 200);
  assert.equal((await ask(400_001)).status, 400);
});
