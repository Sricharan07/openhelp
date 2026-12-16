import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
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

async function pilot(t) {
  const ledger = openLedger(':memory:', {});
  const invite = ledger.issue();
  const provider = {
    model: () => 'mock',
    async *chat({ text }) { yield 'reply '; yield text; },
    async *transcribe(config, audio) {
      yield { status: 'connected', provider: 'mock' };
      for await (const frame of audio) yield { text: config.channel + ':' + frame.length, is_final: true };
    },
  };
  const server = createGateway({ ledger, provider });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); ledger.close(); });
  const host = '127.0.0.1:' + server.address().port;
  function call(path, body, headers = { 'x-openhelp-key': invite.key }) {
    return fetch('http://' + host + path, {
      headers: { ...headers, 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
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
