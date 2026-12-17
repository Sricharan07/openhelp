import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { chatTimeoutMs, createProvider, supportedAudio } from './providers.mjs';
import { openLedger } from './ledger.mjs';

const maxBody = 4 * 1024 * 1024;
const maxText = 400_000; // About 100K tokens; Haiku costs five times more above that.
const maxChatsPerInvite = 4;
const maxChats = 8;

function reply(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

async function jsonBody(req) {
  const parts = [];
  let size = 0;
  for await (const bytes of req) {
    size += bytes.length;
    if (size > maxBody) throw Error('too_large');
    parts.push(bytes);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

function parseChat(body) {
  const { messages, images = [], system = '', language = '' } = body;
  const text = messages?.[0]?.content;
  if (!Array.isArray(messages) || messages.length !== 1 || messages[0]?.role !== 'user' ||
      typeof text !== 'string' || !text.trim() || typeof system !== 'string' ||
      text.length + system.length > maxText || typeof language !== 'string' || language.length > 64 ||
      !Array.isArray(images) || images.length > 4) throw Error('invalid_chat');
  const blocks = images.map(({ mime_type, data }) => {
    if (!['image/jpeg', 'image/png'].includes(mime_type) || typeof data !== 'string' ||
        !data.length || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) throw Error('invalid_image');
    return { mime_type, data };
  });
  // Anything the app does not label is treated as an answer someone is waiting for.
  const purpose = ['background', 'extraction'].includes(body.purpose) ? body.purpose : undefined;
  return { text, system, language, images: blocks, purpose, fast: body.fast_mode === true };
}

// Optional speech settings. ElevenLabs refuses the whole session if one is out of
// range, so anything unusable is dropped rather than passed on.
function parseSpeech({ keyterms, silence }) {
  return {
    keyterms: (Array.isArray(keyterms) ? keyterms : [])
      .filter(term => typeof term === 'string' && term.trim() && term.length <= 20).slice(0, 50),
    silence: typeof silence === 'number' && silence >= 0.3 && silence <= 3 ? silence : 0.75,
  };
}

export function createGateway({ provider, ledger }) {
  const chats = new Set();

  // Returns the background requests to stop so this one can run, or null if it
  // has to be refused. Answers are never stopped, and background work never
  // stops anything.
  function admit(id, background) {
    const stop = new Set();
    for (const [mine, max] of [[true, maxChatsPerInvite], [false, maxChats]]) {
      const running = [...chats].filter(chat => !stop.has(chat) && (!mine || chat.id === id));
      if (running.length < max) continue;
      const oldest = background ? undefined : running.find(chat => chat.background);
      if (!oldest) return null;
      stop.add(oldest);
    }
    return stop;
  }

  const channels = new Set();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
  const server = createServer({ requestTimeout: 15000, headersTimeout: 8000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Request-Id', randomUUID());
    handle(req, res).catch(() => {
      if (!res.headersSent) reply(res, 500, { error: 'server_error' });
      else res.destroy();
    });
  });
  server.maxConnections = 64;

  async function handle(req, res) {
    const route = req.method + ' ' + req.url;
    if (route === 'GET /healthz') return reply(res, 200, { ok: true });
    if (!['POST /v1/chat', 'POST /v1/pro/verify', 'GET /v1/usage'].includes(route)) {
      return reply(res, 404, { error: 'not_found' });
    }
    const verify = route === 'POST /v1/pro/verify';
    const key = verify ? req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1] : req.headers['x-openhelp-key'];
    const id = ledger.authenticate(key);
    if (!id) return reply(res, 401, { error: 'key_not_found' });
    if (verify) return reply(res, 200, { ok: true, has_pro: true, plan: 'pilot' });
    if (route === 'GET /v1/usage') return reply(res, 200, ledger.usage(id));

    if (Number(req.headers['content-length']) > maxBody) return reply(res, 413, { error: 'too_large' });
    let input, stream;
    try {
      const body = await jsonBody(req);
      input = parseChat(body);
      stream = body.stream === true;
    } catch {
      return reply(res, 400, { error: 'invalid_chat' });
    }
    const background = input.purpose !== undefined;
    const stopped = admit(id, background);
    if (!stopped) return reply(res, 429, { error: 'busy' });
    if (!ledger.reserve(id, 'ai', { background })) return reply(res, 429, { error: 'ai_quota_exceeded' });

    const controller = new AbortController();
    const chat = { id, background, stop() { chats.delete(chat); controller.abort(); } };
    for (const other of stopped) other.stop();
    chats.add(chat);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(chatTimeoutMs)]);
    res.once('close', chat.stop);
    const model = provider.model(input);
    try {
      if (stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
      }
      let content = '';
      for await (const delta of provider.chat(input, signal)) {
        if (stream) {
          if (!res.write('data: ' + JSON.stringify({ model, delta }) + '\n\n')) await once(res, 'drain', { signal });
        } else content += delta;
      }
      if (stream) res.end('data: [DONE]\n\n');
      else reply(res, 200, { model, content });
    } catch {
      if (res.destroyed) return;
      const error = controller.signal.aborted ? 'busy' : 'chat_unavailable';
      if (stream) res.end('data: ' + JSON.stringify({ error }) + '\n\n');
      else reply(res, error === 'busy' ? 429 : 502, { error });
    } finally {
      chats.delete(chat);
    }
  }

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/v1/transcribe' || sockets.clients.size >= 24) return socket.destroy();
    sockets.handleUpgrade(req, socket, head, ws => {
      const controller = new AbortController();
      const audio = new PassThrough({ highWaterMark: 256 * 1024 });
      let channel, id, reservation, idle, started, bytes = 0;
      const timer = setTimeout(() => stop('auth_timeout'), 5000);
      function stop(error) {
        if (controller.signal.aborted) return;
        clearTimeout(timer);
        clearTimeout(idle);
        clearInterval(reservation);
        if (channel) channels.delete(channel);
        controller.abort();
        audio.end();
        if (ws.readyState === WebSocket.OPEN) {
          if (error) ws.send(JSON.stringify({ error }));
          ws.close(error ? 1008 : 1000);
        }
      }
      function activity() {
        clearTimeout(idle);
        idle = setTimeout(() => stop('idle_timeout'), 20000);
      }
      ws.on('error', () => stop());
      ws.on('close', () => stop());
      ws.once('message', (data, binary) => {
        if (controller.signal.aborted) return;
        clearTimeout(timer);
        if (binary || data.length > 2048) return stop('invalid_key_format');
        try {
          const config = JSON.parse(data.toString());
          id = ledger.authenticate(config?.key);
          if (!id) return stop('invalid_key_format');
          const rate = config.sample_rate;
          if (!['mic', 'system'].includes(config.channel) || config.audio_channels !== 1 ||
              !supportedAudio(rate, config.language)) {
            return stop('invalid_audio_config');
          }
          const slot = id + ':' + config.channel;
          if (channels.has(slot) || channels.size >= 12) return stop('channel_busy');
          if (!ledger.reserve(id, 'seconds')) return stop('transcription_quota_exceeded');
          channel = slot;
          channels.add(channel);
          idle = setTimeout(() => stop('auth_timeout'), 12000);
          reservation = setInterval(() => {
            try {
              if (!ledger.reserve(id, 'seconds')) stop('transcription_quota_exceeded');
            } catch { stop('server_error'); }
          }, 15000);
          ws.on('message', (frame, isBinary) => {
            if (controller.signal.aborted) return;
            if (!started) return stop('invalid_audio');
            bytes += frame.length;
            const elapsed = (Date.now() - started) / 1000;
            if (!isBinary || frame.length % 2 || !frame.length || bytes > (elapsed + 5) * rate * 2 ||
                audio.readableLength > 256 * 1024 || !audio.write(frame)) return stop('invalid_audio');
            activity();
          });
          (async () => {
            const params = { sample_rate: rate, language: config.language, channel: config.channel, ...parseSpeech(config) };
            for await (const event of provider.transcribe(params, audio, controller.signal)) {
              if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 128 * 1024) break;
              if (event.status === 'connected') {
                started = Date.now();
                activity();
              }
              ws.send(JSON.stringify(event));
            }
          })().then(() => stop(), () => stop(started ? 'upstream_error' : 'provider_unavailable'));
        } catch { stop('invalid_key_format'); }
      });
    });
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const server = createGateway({ ledger: openLedger(), provider: createProvider() });
  server.listen(Number(process.env.PORT || 8787), '127.0.0.1', () => {
    console.log('OpenHelp listening on loopback port', server.address().port);
  });
}
