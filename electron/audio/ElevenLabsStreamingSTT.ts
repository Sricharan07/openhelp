import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { safeDetachAndClose } from './wsSafeTeardown';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { streamingStttWsOptions } from './dnsHelpers';
import type { AutoAnswerPace } from '../intelligence/autoAnswer/AutoAnswerTypes';

const ELEVENLABS_WS_URL = 'wss://api.elevenlabs.io/v1/speech-to-text/realtime';
// Let Scribe commit complete utterances after a short silence. Without an
// explicit strategy the API defaults to manual commits, so OpenHelp received
// accurate partials but could leave the tail of a question uncommitted until
// the server's long safety commit.
export const VAD_SILENCE_THRESHOLD_SECS_BY_PACE: Record<AutoAnswerPace, number> = {
    fast: 0.45,
    balanced: 0.75,
    relaxed: 1.0,
};
// The realtime endpoint accepts at most 50 keyterms (the batch Scribe product
// has a larger limit). Exceeding this rejects the entire WebSocket session.
const MAX_KEYTERMS = 50;
// Scribe v2 Realtime accepts no more than 20 characters per keyterm. Longer
// values reject the realtime session rather than being silently ignored.
const MAX_KEYTERM_CHARS = 20;
// Cap reconnect attempts so a flapping network can't drive an indefinite WS
// open-loop against ElevenLabs (storm risk + per-key rate-limit risk). After
// the cap, emit 'error' so the orchestrator can surface a UI prompt; a
// user-triggered restart via stop()/start() resets the counter to 0.
const RECONNECT_MAX_ATTEMPTS = 10;
const SESSION_READY_TIMEOUT_MS = 10_000;
const DEBUG_RAW_AUDIO_MAX_BYTES = 64 * 1024 * 1024;

const PERMANENT_ERROR_EVENTS = new Set([
    'auth_error',
    'quota_exceeded',
    'input_error',
    'invalid_request',
    'unaccepted_terms',
    'chunk_size_exceeded',
]);
const TRANSIENT_ERROR_EVENTS = new Set([
    'transcriber_error',
    'error',
    'commit_throttled',
    'rate_limited',
    'queue_overflow',
    'resource_exhausted',
    'session_time_limit_exceeded',
]);

type AudioChannel = 'system' | 'mic';

export function keytermsFromContext(context: string): string[] {
    const body = context.replace(/^Names and technical terms:\s*/i, '').replace(/[.\s]+$/g, '');
    if (!body) return [];

    const seen = new Set<string>();
    const keyterms: string[] = [];
    for (const raw of body.split(',')) {
        const term = raw.trim().replace(/^["']+|["']+$/g, '');
        const key = term.toLowerCase();
        if (!term || term.length > MAX_KEYTERM_CHARS || seen.has(key)) continue;
        seen.add(key);
        keyterms.push(term);
        if (keyterms.length === MAX_KEYTERMS) break;
    }
    return keyterms;
}

export interface ElevenLabsTranscriptEvent {
    text: string;
    isFinal: boolean;
    /** Scribe realtime currently does not document a confidence field. */
    confidence?: number;
}

/** Normalize transcript events without double-emitting delayed metadata copies. */
export function normalizeElevenLabsTranscriptEvent(msg: any): ElevenLabsTranscriptEvent | null {
    const type = msg?.type || msg?.message_type;
    const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
    if (!text) return null;

    if (type === 'partial_transcript' || type === 'final_transcript') {
        return { text, isFinal: false };
    }
    if (type === 'committed_transcript') {
        return { text, isFinal: true };
    }

    // *_with_timestamps events are documented as delayed copies of the plain
    // event. They carry metadata, not a new utterance, so emitting them would
    // duplicate the transcript and could fire Auto Answer twice.
    return null;
}

/** Conservatively lift quiet system audio without altering direct microphone input. */
export function normalizeSpeechPcm(samples: Int16Array, channel: AudioChannel): Int16Array {
    if (channel !== 'system' || samples.length === 0) return samples;

    let energy = 0;
    let peak = 0;
    for (const sample of samples) {
        const magnitude = Math.abs(sample);
        energy += sample * sample;
        if (magnitude > peak) peak = magnitude;
    }
    const rms = Math.sqrt(energy / samples.length);
    // Do not amplify digital silence or a barely measurable noise floor.
    if (rms < 32 || peak < 96) return samples;

    const targetRms = 3200;
    const headroomGain = 30000 / peak;
    const gain = Math.min(6, targetRms / rms, headroomGain);
    if (gain < 1.15) return samples;

    const normalized = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
        normalized[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i] * gain)));
    }
    return normalized;
}

/**
 * Band-limit while resampling PCM. The old implementation selected one sample
 * from every 48kHz frame, which aliases high-frequency system audio into the
 * speech band. A weighted box integration is inexpensive, deterministic, and
 * materially cleaner for the common 48kHz -> 16kHz path.
 */
export function resampleSpeechPcm(
    input: Int16Array,
    inputRate: number,
    outputRate: number,
): Int16Array {
    if (!input.length || inputRate <= 0 || outputRate <= 0 || inputRate === outputRate) return input;
    const ratio = inputRate / outputRate;
    const outputLength = Math.max(1, Math.floor(input.length / ratio));
    const output = new Int16Array(outputLength);

    if (ratio < 1) {
        for (let i = 0; i < outputLength; i++) {
            const source = i * ratio;
            const left = Math.floor(source);
            const right = Math.min(input.length - 1, left + 1);
            const fraction = source - left;
            output[i] = Math.round(input[left] * (1 - fraction) + input[right] * fraction);
        }
        return output;
    }

    for (let i = 0; i < outputLength; i++) {
        const start = i * ratio;
        const end = Math.min(input.length, (i + 1) * ratio);
        const first = Math.floor(start);
        const last = Math.ceil(end);
        let sum = 0;
        let weight = 0;
        for (let source = first; source < last; source++) {
            const overlap = Math.max(0, Math.min(end, source + 1) - Math.max(start, source));
            if (overlap > 0 && source < input.length) {
                sum += input[source] * overlap;
                weight += overlap;
            }
        }
        output[i] = Math.max(-32768, Math.min(32767, Math.round(sum / Math.max(weight, 1))));
    }
    return output;
}

export class ElevenLabsStreamingSTT extends EventEmitter {
    private apiKey: string;
    private ws: WebSocket | null = null;
    private isActive = false;
    private shouldReconnect = false;
    private reconnectAttempts = 0;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private sessionReadyTimer: NodeJS.Timeout | null = null;
    private inputSampleRate = 48000; // what the mic/system audio captures at
    private targetSampleRate = 16000; // what ElevenLabs Scribe v2 requires
    
    private buffer: Buffer[] = [];
    private isConnecting = false;
    private isSessionReady = false;
    private readonly languageCode = 'en';
    private keyterms: string[] = [];
    private endpointPace: AutoAnswerPace = 'balanced';
    private readonly channel: AudioChannel;
    
    private debugWriteStream: fs.WriteStream | null = null;
    private debugPath: string | null = null;
    private debugBytes = 0;
    
    // Chunk buffering properties (100ms @ 16k = 1600 samples). Smaller network
    // frames lower partial-transcript and endpoint latency without changing VAD.
    private pcmAccumulator: Int16Array[] = [];
    private pcmAccumulatorLen = 0;
    private readonly SEND_THRESHOLD_SAMPLES = 1600;
    
    private debugMessageCount = 0;

    constructor(apiKey: string, channel: AudioChannel = 'system') {
        super();
        this.apiKey = apiKey;
        this.channel = channel;
        this.openDebugStream();
    }

    private openDebugStream(): void {
        // Raw interview audio is sensitive. It is disabled by default even in
        // development and must be explicitly opted into for a debugging run.
        if (process.env.OPENHELP_DEBUG_RAW_AUDIO === '1' && !this.debugWriteStream) {
            try {
                const debugPath = path.join(os.homedir(), `elevenlabs_${this.channel}_debug.raw`);
                this.debugWriteStream = fs.createWriteStream(debugPath);
                this.debugPath = debugPath;
                this.debugBytes = 0;
                console.log(`[ElevenLabsStreaming:${this.channel}] Audio debug stream opened at: ${debugPath}`);
            } catch (e) {
                console.error(`[ElevenLabsStreaming:${this.channel}] Failed to open debug stream:`, e);
            }
        }
    }

    public setSampleRate(rate: number): void {
        this.inputSampleRate = rate;
        console.log(`[ElevenLabsStreaming] Input sample rate set to ${rate}Hz`);
        // We always downsample to 16000Hz for ElevenLabs
    }

    /** No-op - channel count is expected to be mono by ElevenLabs Scribe */
    public setAudioChannelCount(_count: number): void {}

    /** This interview build intentionally pins Scribe to English. */
    public setRecognitionLanguage(key: string): void {
        if (key !== 'english-us' && key !== 'english-uk' && key !== 'english-in'
            && key !== 'english-au' && key !== 'english-ca') {
            console.log(`[ElevenLabsStreaming:${this.channel}] Ignoring non-English recognition language; Scribe is pinned to en.`);
        }
    }

    /** No-op - credentials passed via API key */
    public setCredentials(_path: string): void {}

    /** Tune Scribe's server-VAD boundary to the same pace as Auto Answer. */
    public setEndpointPace(pace: AutoAnswerPace): void {
        if (this.endpointPace === pace) return;
        this.endpointPace = pace;
        console.log(`[ElevenLabsStreaming:${this.channel}] Endpoint pace changed`, { pace });
        this.reconnectForConfigChange();
    }

    /** Convert OpenHelp's attachment glossary into Scribe realtime keyterms. */
    public setContext(context: string): void {
        const next = keytermsFromContext(context);
        if (next.length === this.keyterms.length && next.every((term, index) => term === this.keyterms[index])) return;
        this.keyterms = next;
        console.log(`[ElevenLabsStreaming:${this.channel}] Recognition keyterms updated`, { count: next.length });

        // Context normally arrives before start(). If it changes mid-meeting,
        // reconnect once so the new terms apply to the next utterance.
        this.reconnectForConfigChange();
    }

    private reconnectForConfigChange(): void {
        if (!this.isActive) return;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        const activeWs = this.ws;
        this.clearSessionReadyTimer();
        this.ws = null;
        this.isConnecting = false;
        this.isSessionReady = false;
        if (activeWs) safeDetachAndClose(activeWs);
        this.connect();
    }

    public start(): void {
        if (this.isActive) return;
        if (this.isConnecting) return; // Already mid-connect (prevents double-connect race)
        this.openDebugStream();
        this.isActive = true;          // Set immediately so write() buffers audio during WS handshake
        this.shouldReconnect = true;
        this.reconnectAttempts = 0;
        this.connect();
    }

    public stop(): void {
        this.shouldReconnect = false;
        this.clearSessionReadyTimer();
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.ws) {
            // safeDetachAndClose (F-201): setRecognitionLanguage does
            // stop()+start(), so this runs mid-handshake — a CONNECTING
            // socket's abort error must not escape listener-less.
            safeDetachAndClose(this.ws);
            this.ws = null;
        }
        this.isActive = false;
        this.isConnecting = false;
        this.isSessionReady = false;
        this.buffer = [];
        this.pcmAccumulator = [];
        this.pcmAccumulatorLen = 0;
        if (this.debugWriteStream) {
            const stream = this.debugWriteStream;
            const debugPath = this.debugPath;
            this.debugWriteStream = null;
            this.debugPath = null;
            stream.end(() => {
                if (debugPath && process.env.OPENHELP_RETAIN_DEBUG_RAW_AUDIO !== '1') {
                    fs.unlink(debugPath, () => {});
                }
            });
        }
        console.log('[ElevenLabsStreaming] Stopped');
    }

    public finalize(): void {
        if (!this.isActive || !this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isSessionReady) return;

        if (this.pcmAccumulatorLen > 0) {
            const combined = new Int16Array(this.pcmAccumulatorLen);
            let offset = 0;
            for (const arr of this.pcmAccumulator) {
                combined.set(arr, offset);
                offset += arr.length;
            }
            this.pcmAccumulator = [];
            this.pcmAccumulatorLen = 0;
            try {
                const prepared = normalizeSpeechPcm(combined, this.channel);
                this.writeDebugAudio(prepared);
                this.ws.send(JSON.stringify({
                    message_type: 'input_audio_chunk',
                    audio_base_64: Buffer.from(prepared.buffer, prepared.byteOffset, prepared.byteLength).toString('base64'),
                }));
                console.log('[ElevenLabsStreaming] Finalize — flushed pending accumulator');
            } catch (err) {
                console.error('[ElevenLabsStreaming] Finalize flush failed:', err);
            }
        }
    }

    /**
     * Write raw PCM audio data.
     * ElevenLabs WebSocket expects "input_audio_chunk" in base64 16-bit PCM.
     * Note: Input from OpenHelp DSP is 32-bit Float PCM (F32).
     */
    public write(chunk: Buffer): void {
        if (!this.isActive) return;

        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isSessionReady) {
            this.buffer.push(chunk);
            if (this.buffer.length > 500) {
                this.buffer.shift(); // Cap buffer size
                console.warn('[ElevenLabsStreaming] Buffer full — oldest audio chunk dropped.');
            }

            // An OPEN socket can still be waiting for ElevenLabs'
            // `session_started` event. That is a healthy provider handshake,
            // not a disconnected socket. Starting a second connection here
            // overwrites `this.ws`; the first socket's delayed events can then
            // corrupt the new socket's state and turn the buffer flush below
            // into a tight requeue loop.
            const socketCanBecomeReady = this.ws
                && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN);
            if (!socketCanBecomeReady && !this.isConnecting && this.shouldReconnect && !this.reconnectTimer) {
                console.log('[ElevenLabsStreaming] WS not ready. Lazy connecting on new audio...');
                this.connect();
            }
            return;
        }

        // Snapshot ws reference before async operations to guard against concurrent close
        const ws = this.ws;

        try {
            // The input buffer from the native module is ALREADY 16-bit PCM (Int16LE).
            // Do NOT read it as Float32.
            const inputS16 = new Int16Array(chunk.buffer, chunk.byteOffset, chunk.byteLength / 2);
            
            const outputS16 = resampleSpeechPcm(inputS16, this.inputSampleRate, this.targetSampleRate);

            // Accumulate
            this.pcmAccumulator.push(outputS16);
            this.pcmAccumulatorLen += outputS16.length;

            if (this.pcmAccumulatorLen >= this.SEND_THRESHOLD_SAMPLES) {
                // Combine
                const combined = new Int16Array(this.pcmAccumulatorLen);
                let offset = 0;
                for (const arr of this.pcmAccumulator) {
                    combined.set(arr, offset);
                    offset += arr.length;
                }

                // Reset
                this.pcmAccumulator = [];
                this.pcmAccumulatorLen = 0;

                const prepared = normalizeSpeechPcm(combined, this.channel);
                this.writeDebugAudio(prepared);
                const base64 = Buffer.from(prepared.buffer, prepared.byteOffset, prepared.byteLength).toString('base64');
                // ElevenLabs Scribe v2 requires fields message_type and audio_base_64
                // Use the snapshot captured earlier to avoid null-dereference from concurrent close
                if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({
                        message_type: 'input_audio_chunk',
                        audio_base_64: base64,
                    }));
                }
            }
        } catch (err) {
            console.warn('[ElevenLabsStreaming] write failed:', err);
        }
    }

    /**
     * Drain only the buffer that existed when this session became ready.
     *
     * Never iterate the live `this.buffer`: if the owning socket changes while
     * draining, write() must be allowed to requeue without extending the same
     * loop forever. Any unprocessed snapshot tail is restored for the next
     * healthy session, still respecting the normal 500-chunk cap.
     */
    private flushBufferedAudio(owner: WebSocket): void {
        const pending = this.buffer;
        this.buffer = [];

        for (let index = 0; index < pending.length; index++) {
            if (owner !== this.ws || owner.readyState !== WebSocket.OPEN || !this.isSessionReady) {
                this.buffer = pending.slice(index).concat(this.buffer);
                if (this.buffer.length > 500) {
                    this.buffer.splice(0, this.buffer.length - 500);
                    console.warn('[ElevenLabsStreaming] Buffer full while restoring interrupted session; oldest audio dropped.');
                }
                return;
            }
            this.write(pending[index]);
        }
    }

    private writeDebugAudio(samples: Int16Array): void {
        if (!this.debugWriteStream) return;
        const remaining = DEBUG_RAW_AUDIO_MAX_BYTES - this.debugBytes;
        if (remaining <= 0) {
            const stream = this.debugWriteStream;
            const debugPath = this.debugPath;
            this.debugWriteStream = null;
            this.debugPath = null;
            stream.end(() => {
                if (debugPath && process.env.OPENHELP_RETAIN_DEBUG_RAW_AUDIO !== '1') {
                    fs.unlink(debugPath, () => {});
                }
            });
            console.warn(`[ElevenLabsStreaming:${this.channel}] Raw audio debug cap reached; recording stopped.`);
            return;
        }
        const bytes = Buffer.from(samples.buffer, samples.byteOffset, Math.min(samples.byteLength, remaining));
        this.debugBytes += bytes.length;
        this.debugWriteStream.write(bytes);
    }

    private connect(): void {
        if (this.isConnecting) return;
        // `open` fires before Scribe's `session_started`. During that interval
        // isConnecting is false but the existing socket is still the one that
        // must finish becoming ready; never replace it with a second socket.
        if (this.ws
            && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) return;
        this.isConnecting = true;
        this.isSessionReady = false;
        
        console.log(`[ElevenLabsStreaming] Connecting`, { hasApiKey: Boolean(this.apiKey) });

        // Timestamp events are unused and cannot be combined with background
        // filtering. Filtering is more useful for calls with nearby speakers.
        const params = new URLSearchParams({
            model_id: 'scribe_v2_realtime',
            audio_format: `pcm_${this.targetSampleRate}`,
            commit_strategy: 'vad',
            vad_silence_threshold_secs: String(VAD_SILENCE_THRESHOLD_SECS_BY_PACE[this.endpointPace]),
            filter_background_audio: 'true',
            language_code: this.languageCode,
        });
        for (const keyterm of this.keyterms) params.append('keyterms', keyterm);
        const url = `${ELEVENLABS_WS_URL}?${params.toString()}`;

        // Keyterms can contain private resume names, so never log the raw URL.
        console.log(`[ElevenLabsStreaming:${this.channel}] Connecting to Scribe realtime`, {
            sampleRate: this.targetSampleRate,
            language: this.languageCode || 'auto',
            keytermCount: this.keyterms.length,
            backgroundFilter: true,
            endpointPace: this.endpointPace,
        });

        // streamingStttWsOptions: IPv4-only DNS + 15s handshake cap (dnsHelpers.ts).
        const ws = new WebSocket(url, streamingStttWsOptions({
            headers: {
                'xi-api-key': this.apiKey,
            },
        }) as any);
        this.ws = ws;

        ws.on('open', () => {
            if (ws !== this.ws) {
                safeDetachAndClose(ws);
                return;
            }
            // Guard: stop() calls removeAllListeners() before closing, so this handler
            // normally won't fire after stop(). But if there's a narrow race, bail out.
            if (!this.isActive || !this.shouldReconnect) {
                this.ws = null;
                this.isConnecting = false;
                safeDetachAndClose(ws);
                return;
            }
            this.isConnecting = false;
            console.log('[ElevenLabsStreaming] Connected');

            this.clearSessionReadyTimer();
            this.sessionReadyTimer = setTimeout(() => {
                if (ws !== this.ws || this.isSessionReady) return;
                this.recoverSocket(ws, new Error('ElevenLabs session_started timed out'));
            }, SESSION_READY_TIMEOUT_MS);
            this.sessionReadyTimer.unref?.();

            // Note: ElevenLabs requires waiting for 'session_started' before sending audio.
            // Buffer flush happens in the 'session_started' message handler below.
        });

        ws.on('message', (data: WebSocket.RawData) => {
            if (ws !== this.ws) return;
            try {
                const rawStr = data.toString();
                const msg = JSON.parse(rawStr);

                // Note: The websocket API might use "type" or "message_type"
                const msgType = msg.type || msg.message_type;
                if (this.debugMessageCount < 10) {
                    // Do not log text, word timestamps, or session config: they
                    // can contain transcript content and private keyterms.
                    console.log(`[ElevenLabsStreaming:${this.channel}] Event[${this.debugMessageCount}]`, { type: msgType });
                    this.debugMessageCount++;
                }

                const transcript = normalizeElevenLabsTranscriptEvent(msg);
                if (transcript) {
                    this.reconnectAttempts = 0;
                    this.emit('transcript', transcript);
                    if (transcript.isFinal) {
                        // A VAD commit is Scribe's definitive utterance boundary.
                        // Auto Answer applies its own short confirmation budget;
                        // no synthetic provider confidence is attached here.
                        this.emit('endpoint', { type: 'speech_final' });
                    }
                    return;
                }

                switch (msgType) {
                    case 'session_started':
                        console.log(`[ElevenLabsStreaming:${this.channel}] Session started`);
                        this.isSessionReady = true;
                        this.clearSessionReadyTimer();

                        // Flush a fixed snapshot so a connection change can
                        // requeue audio without extending this loop forever.
                        this.flushBufferedAudio(ws);
                        break;

                    default:
                        if (PERMANENT_ERROR_EVENTS.has(msgType)) {
                            const error = new Error(`ElevenLabs ${msgType}: ${msg.error || msg.message || 'request rejected'}`);
                            console.error(`[ElevenLabsStreaming:${this.channel}] Permanent server error:`, error.message);
                            this.shouldReconnect = false;
                            this.clearSessionReadyTimer();
                            if (this.reconnectTimer) {
                                clearTimeout(this.reconnectTimer);
                                this.reconnectTimer = null;
                            }
                            this.emit('error', error);
                            ws.close();
                        } else if (TRANSIENT_ERROR_EVENTS.has(msgType)) {
                            const error = new Error(`ElevenLabs ${msgType}: ${msg.error || msg.message || 'temporary transcription failure'}`);
                            console.error(`[ElevenLabsStreaming:${this.channel}] Transient server error:`, error.message);
                            if (msgType === 'commit_throttled') this.emit('error', error);
                            else this.recoverSocket(ws, error);
                        } else if (msgType === 'insufficient_audio_activity') {
                            console.warn(`[ElevenLabsStreaming:${this.channel}] Session idle; waiting for audio-driven reconnect.`);
                        } else if (msgType === 'final_transcript_with_timestamps'
                            || msgType === 'committed_transcript_with_timestamps'
                            || msgType === 'committed_transcript_entities') {
                            // Delayed metadata companions are intentionally not
                            // transcript events; see normalizeElevenLabsTranscriptEvent.
                            break;
                        } else if (msg.error) {
                            const error = new Error(`ElevenLabs ${msgType || 'unknown'}: ${msg.error}`);
                            console.error(`[ElevenLabsStreaming:${this.channel}] Server error:`, error.message);
                            this.emit('error', error);
                        } else {
                            console.log(`[ElevenLabsStreaming:${this.channel}] Received message:`, msgType, Object.keys(msg));
                        }
                }
            } catch (err) {
                console.error('[ElevenLabsStreaming] Failed to parse message:', err);
            }
        });

        ws.on('close', (code, reason) => {
            if (ws !== this.ws) return;
            this.clearSessionReadyTimer();
            // Null out the ws reference immediately to prevent stale reuse
            this.ws = null;
            this.isConnecting = false;
            this.isSessionReady = false;
            console.log(`[ElevenLabsStreaming] Closed: code=${code} reason=${reason}`);
            if (!this.shouldReconnect) {
                // An explicit stop owns the lifecycle and should leave the
                // provider inactive.
                this.isActive = false;
            } else if (code !== 1000) {
                this.scheduleReconnect();
            } else {
                // ElevenLabs can close an otherwise healthy session normally
                // after a stretch of silence. Keep the provider active so the
                // next audio chunk takes write()'s lazy-connect path.
                console.log('[ElevenLabsStreaming] Idle session closed normally; waiting for audio to reconnect.');
            }
        });

        ws.on('error', (err) => {
            if (ws !== this.ws) return;
            console.error('[ElevenLabsStreaming] WS error:', err);
            this.recoverSocket(ws, err);
        });
    }

    private clearSessionReadyTimer(): void {
        if (this.sessionReadyTimer) clearTimeout(this.sessionReadyTimer);
        this.sessionReadyTimer = null;
    }

    private recoverSocket(ws: WebSocket, error: Error): void {
        if (ws !== this.ws) return;
        this.clearSessionReadyTimer();
        this.ws = null;
        this.isConnecting = false;
        this.isSessionReady = false;
        safeDetachAndClose(ws);
        if (this.isActive && this.shouldReconnect && !this.reconnectTimer) {
            this.scheduleReconnect();
            if (!this.shouldReconnect) return; // The retry-cap error already explains the terminal state.
        }
        this.emit('error', error);
    }

    private scheduleReconnect(): void {
        if (!this.shouldReconnect) return;

        if (this.reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) {
            console.error(`[ElevenLabsStreaming] Max reconnect attempts (${RECONNECT_MAX_ATTEMPTS}) reached — giving up`);
            // Latch off the reconnect path so write()'s lazy-connect (line 154)
            // cannot resurrect the storm on the next audio chunk. start() resets
            // shouldReconnect=true so a user-triggered restart still works.
            // Mirrors the auth_error pattern at line ~317.
            this.shouldReconnect = false;
            this.emit('error', new Error('ElevenLabsStreamingSTT: max reconnect attempts exceeded'));
            return;
        }

        const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);
        this.reconnectAttempts++;

        console.log(`[ElevenLabsStreaming] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS})...`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.shouldReconnect) {
                this.connect();
            }
        }, delay);
    }
}
