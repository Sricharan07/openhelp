import { on } from 'node:events';
import Anthropic from '@anthropic-ai/sdk';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import OpenAI from 'openai';
import WebSocket from 'ws';

export const haiku = 'claude-haiku-5-5';
const fast = 'gpt-5.4-mini';
// The same limits as the desktop app's own Claude calls (getClaudeMaxOutput in
// electron/LLMHelper.ts). 1024 tokens cut off parsed resumes and long code answers.
const maxTokens = 8192;
export const chatTimeoutMs = 120_000;
const usesFast = input => input.fast === true && input.purpose !== 'extraction';
const sampleRates = new Set([8000, 16000, 22050, 24000, 44100, 48000]);
export const supportedAudio = (rate, language) => sampleRates.has(rate) &&
  typeof language === 'string' && /^(?:auto|[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2})$/i.test(language);

export function createProvider({ region = 'us-east-1',
  ssm = new SSMClient({ region, maxAttempts: 2 }),
  makeAnthropic = apiKey => new Anthropic({
    apiKey, authToken: null, maxRetries: 0, baseURL: 'https://api.anthropic.com',
  }),
  makeOpenAI = apiKey => new OpenAI({ apiKey, maxRetries: 0, baseURL: 'https://api.openai.com/v1' }),
  connect = (url, options) => new WebSocket(url, options),
} = {}) {
  async function secret(name, abortSignal) {
    const { Parameter } = await ssm.send(new GetParameterCommand({
      Name: '/openhelp/pilot/' + name, WithDecryption: true,
    }), { abortSignal });
    if (Parameter?.Type !== 'SecureString' || !Parameter.Value?.trim()) throw Error('Parameter missing');
    return Parameter.Value.trim();
  }

  return {
    model: input => usesFast(input) ? fast : haiku,
    async *chat(input, signal) {
      const { text, system, images, language } = input;
      const instructions = [
        system, language && language !== 'auto' ? 'Respond in ' + language + '.' : '',
      ].filter(Boolean).join('\n') || undefined;
      if (usesFast(input)) {
        const client = makeOpenAI(await secret('OPENAI_API_KEY', signal));
        const content = images.map(({ mime_type, data }) => ({
          type: 'input_image', detail: 'auto',
          image_url: 'data:' + mime_type + ';base64,' + data,
        }));
        content.push({ type: 'input_text', text });
        const stream = await client.responses.create({
          model: fast, input: [{ role: 'user', content }],
          instructions,
          store: false, stream: true, reasoning: { effort: 'none' }, max_output_tokens: maxTokens,
        }, { signal });
        for await (const event of stream) {
          if (event.type === 'response.output_text.delta') yield event.delta;
          if (event.type === 'response.completed') return;
          if (['response.failed', 'response.incomplete', 'error'].includes(event.type)) break;
        }
        throw Error('Incomplete model stream');
      }

      const client = makeAnthropic(await secret('ANTHROPIC_API_KEY', signal));
      const content = images.map(({ mime_type, data }) => ({
        type: 'image', source: { type: 'base64', media_type: mime_type, data },
      }));
      content.push({ type: 'text', text });
      const stream = await client.messages.create({
        model: haiku, max_tokens: maxTokens, stream: true,
        // Someone is waiting for the first word, and Haiku 5.5 thinks by default.
        thinking: { type: 'disabled' },
        system: instructions && [{ type: 'text', text: instructions, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content }],
      }, { signal });
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') yield event.delta.text;
        if (event.type === 'message_delta' && event.delta.stop_reason === 'refusal') throw Error('Model declined');
        if (event.type === 'message_stop') return;
        if (event.type === 'error') throw Error('Model stream failed');
      }
      throw Error('Incomplete model stream');
    },

    async *transcribe({ sample_rate: rate, language, keyterms, silence }, audio, signal) {
      const key = await secret('ELEVENLABS_API_KEY', signal);
      signal.throwIfAborted();
      const url = new URL('wss://api.elevenlabs.io/v1/speech-to-text/realtime');
      url.searchParams.set('model_id', 'scribe_v2_realtime');
      url.searchParams.set('audio_format', 'pcm_' + rate);
      url.searchParams.set('commit_strategy', 'vad');
      url.searchParams.set('vad_silence_threshold_secs', String(silence));
      url.searchParams.set('filter_background_audio', 'true');
      for (const term of keyterms) url.searchParams.append('keyterms', term);
      if (language !== 'auto') url.searchParams.set('language_code', language.split('-')[0].toLowerCase());
      const socket = connect(url, {
        headers: { 'xi-api-key': key }, handshakeTimeout: 8000, maxPayload: 512 * 1024,
        perMessageDeflate: false, followRedirects: false,
      });
      // on() forwards errors to the iterator until cleanup. A terminated
      // connection may still emit a late transport error during teardown.
      socket.on('error', () => {});
      let started = false;
      try {
        for await (const [data] of on(socket, 'message', { signal, close: ['close'] })) {
          const event = JSON.parse(data.toString());
          if (event.error || event.message_type.endsWith('_error')) throw Error('Speech service failed');
          if (event.message_type === 'session_started' && !started) {
            started = true;
            sendAudio(socket, audio, rate).catch(() => socket.terminate());
            yield { status: 'connected', provider: 'elevenlabs' };
          } else if (['partial_transcript', 'committed_transcript'].includes(event.message_type) &&
                     typeof event.text === 'string' && event.text.length) {
            yield { text: event.text, is_final: event.message_type === 'committed_transcript' };
          }
        }
        if (!signal.aborted) throw Error('Speech service disconnected');
      } finally {
        socket.terminate();
      }
    },
  };
}

async function sendAudio(socket, audio, rate) {
  const size = Math.floor(rate / 10) * 2;
  let pending = Buffer.alloc(0);
  for await (const frame of audio) {
    pending = Buffer.concat([pending, frame]);
    while (pending.length >= size) {
      if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 512 * 1024) {
        throw Error('Speech connection congested');
      }
      socket.send(JSON.stringify({
        message_type: 'input_audio_chunk', audio_base_64: pending.subarray(0, size).toString('base64'),
        sample_rate: rate,
      }));
      pending = pending.subarray(size);
    }
  }
}
