import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { chatTimeoutMs, createProvider, haiku, supportedAudio } from './providers.mjs';

function parameters(expected) {
  return {
    async send({ input }) {
      assert.deepEqual(input, { Name: '/openhelp/pilot/' + expected, WithDecryption: true });
      return { Parameter: { Type: 'SecureString', Value: 'dummy' } };
    },
  };
}

test('default chat stays on Haiku, fast mode uses only OpenAI including its image block', async () => {
  const calls = [];
  const provider = createProvider({
    ssm: { async send({ input }) {
      assert.equal(input.WithDecryption, true);
      return { Parameter: { Type: 'SecureString', Value: input.Name } };
    } },
    makeAnthropic(key) {
      assert.equal(key, '/openhelp/pilot/ANTHROPIC_API_KEY');
      return { messages: { async create(input) {
        calls.push(input.model);
        assert.equal(input.stream, true);
        assert.deepEqual(input.messages[0].content[0], {
          type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'eA==' },
        });
        assert.deepEqual(input.system, [{
          type: 'text', text: 'Test.\nRespond in French.', cache_control: { type: 'ephemeral' },
        }]);
        assert.equal(input.max_tokens, 8192);
        // Haiku 5.5 thinks unless told not to, and rejects a temperature.
        assert.deepEqual(input.thinking, { type: 'disabled' });
        assert.equal('temperature' in input, false);
        return [
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'one' } },
          { type: 'message_stop' },
        ];
      } } };
    },
    makeOpenAI(key) {
      assert.equal(key, '/openhelp/pilot/OPENAI_API_KEY');
      return { responses: { async create(input) {
        calls.push(input.model);
        assert.equal(input.store, false);
        assert.equal(input.reasoning.effort, 'none');
        assert.equal(input.input[0].content[0].image_url, 'data:image/png;base64,eA==');
        return [{ type: 'response.output_text.delta', delta: 'two' }, { type: 'response.completed' }];
      } } };
    },
  });
  const input = { text: 'test', system: 'Test.', language: 'French', images: [{ mime_type: 'image/png', data: 'eA==' }] };
  assert.equal(haiku, 'claude-haiku-5-5');
  assert.deepEqual(await Array.fromAsync(provider.chat(input)), ['one']);
  assert.deepEqual(calls, [haiku]);
  assert.deepEqual(await Array.fromAsync(provider.chat({ ...input, fast: true })), ['two']);
  assert.deepEqual(calls, [haiku, 'gpt-5.4-mini']);
});

test('every reply has room to finish, and resume or job parsing is never sent to the fast model', async () => {
  const limits = [];
  const provider = createProvider({
    ssm: parameters('ANTHROPIC_API_KEY'),
    makeAnthropic: () => ({ messages: { async create(input) {
      limits.push(input.max_tokens);
      assert.equal(input.system, undefined);
      return [{ type: 'message_stop' }];
    } } }),
    makeOpenAI() { assert.fail('unexpected fast model'); },
  });
  const input = { text: 'resume', images: [], purpose: 'extraction', fast: true };
  assert.equal(provider.model(input), haiku);
  await Array.fromAsync(provider.chat(input));
  await Array.fromAsync(provider.chat({ ...input, purpose: 'background', fast: false }));
  assert.deepEqual(limits, [8192, 8192]);
  // Haiku needs roughly a minute for 8192 tokens.
  assert.ok(chatTimeoutMs >= 120000);
});

test('a declined request is an error, not an empty answer', async () => {
  const provider = createProvider({
    ssm: parameters('ANTHROPIC_API_KEY'),
    makeAnthropic: () => ({ messages: { create: async () => [
      { type: 'message_delta', delta: { stop_reason: 'refusal' } }, { type: 'message_stop' },
    ] } }),
    makeOpenAI() { assert.fail('unexpected fallback'); },
  });
  await assert.rejects(Array.fromAsync(provider.chat({ text: 'test', images: [] })), /declined/);
});

test('truncated Haiku streams fail without sending the request to another provider', async () => {
  const provider = createProvider({
    ssm: parameters('ANTHROPIC_API_KEY'),
    makeAnthropic: () => ({ messages: { create: async () => [{ type: 'message_start' }] } }),
    makeOpenAI() { assert.fail('unexpected fallback'); },
  });
  await assert.rejects(Array.fromAsync(provider.chat({ text: 'test', images: [] })), /Incomplete/);
});

test('unconfigured or plaintext credentials never reach a provider', async () => {
  const provider = createProvider({
    ssm: { send: async () => ({ Parameter: { Type: 'String', Value: 'not-encrypted' } }) },
    makeOpenAI() { assert.fail('unexpected request'); },
  });
  await assert.rejects(Array.fromAsync(provider.chat({ fast: true })), /Parameter missing/);
});

test('Scribe authenticates via header, waits for readiness, frames PCM and closes on abort', async () => {
  assert.ok(supportedAudio(44100, 'auto'));
  assert.ok(!supportedAudio(32000, 'en-US'));
  const audio = new PassThrough();
  const control = new AbortController();
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1, bufferedAmount: 0,
    send(message) { this.emit('sent', JSON.parse(message)); },
    terminate() { this.readyState = 3; },
  });
  const provider = createProvider({
    ssm: parameters('ELEVENLABS_API_KEY'),
    connect(url, options) {
      assert.equal(options.headers['xi-api-key'], 'dummy');
      assert.equal(url.searchParams.get('audio_format'), 'pcm_16000');
      assert.equal(url.searchParams.get('language_code'), 'en');
      assert.equal(url.searchParams.get('filter_background_audio'), 'true');
      assert.equal(url.searchParams.get('vad_silence_threshold_secs'), '0.45');
      assert.deepEqual(url.searchParams.getAll('keyterms'), ['CAN bus', 'Contoso & Co']);
      assert.ok(!url.href.includes('dummy'));
      queueMicrotask(() => socket.emit('message', '{"message_type":"session_started"}'));
      return socket;
    },
  });
  const stream = provider.transcribe({
    language: 'en-US', sample_rate: 16000, keyterms: ['CAN bus', 'Contoso & Co'], silence: 0.45,
  }, audio, control.signal);
  assert.equal((await stream.next()).value.status, 'connected');
  const sent = once(socket, 'sent');
  audio.write(Buffer.alloc(800));
  audio.write(Buffer.alloc(2400));
  const [chunk] = await sent;
  assert.equal(chunk.message_type, 'input_audio_chunk');
  assert.equal(Buffer.from(chunk.audio_base_64, 'base64').length, 3200);
  socket.emit('message', '{"message_type":"partial_transcript","text":"hel"}');
  socket.emit('message', '{"message_type":"committed_transcript","text":"hello"}');
  assert.deepEqual((await stream.next()).value, { text: 'hel', is_final: false });
  assert.deepEqual((await stream.next()).value, { text: 'hello', is_final: true });
  control.abort();
  audio.end();
  await assert.rejects(stream.next(), { name: 'AbortError' });
  assert.equal(socket.readyState, 3);
});
