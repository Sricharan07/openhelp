/**
 * AutoAnswerController — the wiring facade AppState talks to (V2 §24-§28,
 * §42-§46; V3 Amendments 1, 4, 6).
 *
 *   STT event → ingest() → TurnManager → commit
 *        → Detector (extractor + acts + answerability)
 *        → Dedup (normalized → Jaccard → embedding on survivors)
 *        → Policy (ternary auto | offer | silent, + wait/queue)
 *        → ChannelGate (user silent? boundary clean?) → hold or dispatch
 *        → host.dispatch(question) → existing What-to-Answer generation
 *
 * AppState owns lifecycle and plumbing only. The controller owns the state
 * machine (V2 §18), question identity (V2 §20), the generation guards (V2
 * §28/§46) and every skip reason (V2 §30). Telemetry (V2 §29) is structured
 * and carries NO transcript text.
 *
 * With the toggle OFF nothing here runs: `ingest` returns before touching any
 * state, no timer is armed, no telemetry fires — a test pins that.
 */

import type { TranscriptSegment } from '../../SessionTracker';
import type { TranscriptTurn } from '../../llm/transcriptCleaner';
import type { SpeechEdge } from '../../audio/speechEdge';
import type { Clock, ClockTimer } from './AutoAnswerClock';
import { systemClock } from './AutoAnswerClock';
import { AutoAnswerTurnManager, CANDIDATE_GAP_MS } from './AutoAnswerTurnManager';
import { AutoAnswerDetector, scoreCandidate, isTrailingFragment } from './AutoAnswerDetector';
import { AutoAnswerDedup, REUSE_THRESHOLD, type Embedder } from './AutoAnswerDedup';
import { AutoAnswerQueue, MAX_QUEUE_DEPTH } from './AutoAnswerQueue';
import { evaluateAutoAnswerPolicy, DEFAULT_THRESHOLDS, type AutoAnswerThresholds } from './AutoAnswerPolicy';
import { AutoAnswerChannelGate, type AutoAnswerChannelTuning } from './AutoAnswerChannelGate';
import type {
    AutoAnswerCandidate, AutoAnswerPace, AutoAnswerQuestion, AutoAnswerSkipReason, AutoAnswerState,
    AutoAnswerTelemetryEvent, TranscriptEndpointEvent,
} from './AutoAnswerTypes';
import type { AsyncTurnPredictor, TurnPredictor } from './AutoAnswerTurnPredictor';

/** Retry cadence while a question waits for the engine (cooldown has no event). Unfitted placeholder. */
export const QUEUE_RETRY_MS = 500;
/**
 * Post-commit rhetorical hold (V3 Amendment 3): measured from the
 * interviewer's end of speech, cancelled if they resume ("Why do we do it
 * that way? Well, because…"). A quiet-window commit has usually waited this
 * long already; an instant provider/predictor commit pays it. Unfitted placeholder.
 */
export const RHETORICAL_HOLD_MS = 600;
export const RHETORICAL_HOLD_MS_BY_PACE: Record<AutoAnswerPace, number> = {
    fast: 200,
    balanced: RHETORICAL_HOLD_MS,
    relaxed: 850,
};
/**
 * Speaker audio can hit the mic VAD before the transcript-level echo matcher
 * proves it is leakage. Give that proof one short window before treating an
 * already-active mic edge as the candidate answering the question.
 */
export const MIC_ECHO_RECONCILIATION_MS = 800;
/**
 * False barge-in recovery (live, 2026-10-20): a question dropped because the mic
 * "heard the user start answering" is answered after all when that speech ends
 * without FALSE_BARGE_IN_MIN_WORDS transcribed words — keyboard clatter, a
 * cough or "okay". Long enough for the mic STT to deliver a real answer's final.
 */
export const FALSE_BARGE_IN_RECOVERY_MS = 3000;
export const FALSE_BARGE_IN_MIN_WORDS = 3;
/** An offer card auto-expires after this (V3 Amendment 4: "~10 s or on topic change"). Unfitted placeholder. */
export const OFFER_TTL_MS = 10_000;

export type OfferRetractReason = 'expired' | 'replaced' | 'committed' | 'topic_change' | 'meeting_stop' | 'user_answering';

export interface SpeculativeSnapshot {
    /** The questionId the engine's speculative run was keyed on, if the controller supplied one. */
    questionId: string | null;
    text: string | null;
}

export interface AutoAnswerControllerHost {
    isEnabled(): boolean;
    isMeetingActive(): boolean;
    meetingGeneration(): number;
    /** IntelligenceEngine.canAutoAnswer(): mode idle/assist AND cooldown elapsed. */
    engineAccepting(): boolean;
    /** A MANUAL What-to-Answer is streaming. */
    manualAnswerActive(): boolean;
    /** The recent finalized turns + interim partial (LiveTranscriptBrain.getHotWindow). */
    recentTurns(): TranscriptTurn[];
    /** The engine's current speculative cache identity, for keyed reuse (V3 Amendment 6). */
    speculativeSnapshot?(): SpeculativeSnapshot;
    /** Tell the engine which candidate is current so a speculative run it starts is keyed to it. */
    noteCandidate?(questionId: string, candidateGeneration: number): void;
    dispatch(question: AutoAnswerQuestion, options: { reuseSpeculative: boolean; signal: AbortSignal; onStarted: () => void }): void | Promise<void>;
    /** Render the ONE offer card (replaces any previous one). Absent host → offers are telemetry only. */
    offer?(question: AutoAnswerQuestion): void;
    /** Remove the offer card (expired / replaced / committed / topic change / meeting stop). */
    retractOffer?(questionId: string, reason: OfferRetractReason): void;
    cancelAutomaticAnswer(reason: 'user_barge_in' | 'interviewer_resumed'): boolean;
    telemetry?(event: AutoAnswerTelemetryEvent): void;
    /** Verbose log line (reason codes only, never text). */
    log?(line: string): void;
}

export interface AutoAnswerControllerOptions {
    clock?: Clock;
    embed?: Embedder | null;
    thresholds?: AutoAnswerThresholds;
    channelTuning?: Partial<AutoAnswerChannelTuning>;
    pace?: AutoAnswerPace;
    /**
     * Tier-2 endpoint evidence (V3 Amendment 2/3). Optional: absent → the
     * provider endpoint + quiet window decide, exactly as before.
     */
    turnPredictor?: TurnPredictor | AsyncTurnPredictor | null;
    /** Let the generation model decide whether each stable live moment needs help. */
    modelOwnsSemantics?: boolean;
}

interface Committed {
    question: AutoAnswerQuestion;
    candidate: AutoAnswerCandidate;
    committedAt: number;
}

export class AutoAnswerController {
    private readonly clock: Clock;
    private readonly turns: AutoAnswerTurnManager;
    private readonly detector = new AutoAnswerDetector();
    private readonly dedup: AutoAnswerDedup;
    private readonly queue = new AutoAnswerQueue();
    private readonly channels: AutoAnswerChannelGate;
    private thresholds: AutoAnswerThresholds;

    private state: AutoAnswerState = 'idle';
    private questionSequence = 0;
    /** The latest committed question (the only one allowed to dispatch). */
    private current: Committed | null = null;
    /** startedAt of the accumulation behind `current`, to recognise a revision. */
    private currentStartedAt: number | null = null;
    private holdTimer: ClockTimer | null = null;
    /** A post-commit rhetorical hold is running for `current` (distinct from channel holds for telemetry). */
    private rhetoricalHold = false;
    private retryTimer: ClockTimer | null = null;
    private readonly predictor: TurnPredictor | AsyncTurnPredictor | null;
    private readonly modelOwnsSemantics: boolean;
    /** The single live offer card, if any (V3 Amendment 4: one card, replaced in place). */
    private activeOffer: { question: AutoAnswerQuestion; timer: ClockTimer } | null = null;
    private unsubscribePredictor: (() => void) | null = null;
    /** Epoch ms the interviewer last started speaking (for the predictor's speechDurationMs). */
    private interviewerSpeechStartedAt: number | null = null;
    private lastDispatchedText: string | null = null;
    private automaticAnswerInFlight = false;
    private dispatchCancellation: AbortController | null = null;
    private dispatchPreparing = false;
    private micBargeInTimer: ClockTimer | null = null;
    /** Monotonic token so an awaited dedup/dispatch can tell it was superseded. */
    private evaluation = 0;

    constructor(private readonly host: AutoAnswerControllerHost, options: AutoAnswerControllerOptions = {}) {
        this.clock = options.clock ?? systemClock;
        this.dedup = new AutoAnswerDedup(options.embed ?? null);
        this.channels = new AutoAnswerChannelGate(options.channelTuning);
        this.thresholds = options.thresholds ?? DEFAULT_THRESHOLDS;
        this.predictor = options.turnPredictor ?? null;
        this.modelOwnsSemantics = options.modelOwnsSemantics === true;
        if (this.predictor && isAsyncPredictor(this.predictor)) {
            this.unsubscribePredictor = this.predictor.subscribe((prediction) => {
                if (!this.host.isEnabled()) return;
                this.turns.onLocalPrediction(prediction.pEndpoint);
            });
        }
        this.turns = new AutoAnswerTurnManager({
            onCommit: (c) => this.onCommit(c),
            onRevision: (c) => this.onRevision(c),
            onEndpointEvent: (e) => this.onEndpointEvent(e),
            onDiscard: (c, reason) => {
                // The user took the floor before the interviewer's turn was
                // judged: they did not need help. Machine-readable, never silent.
                this.skip(reason === 'user_turn' ? 'user_answering' : 'incomplete', undefined, { candidateWordCount: wordCount(c.text) });
                if (this.state === 'possible_question' || this.state === 'speculating') this.setState('listening');
            },
        }, this.clock, options.pace ?? 'balanced');
    }

    // ── lifecycle (AppState) ───────────────────────────────────────────────

    onMeetingStart(): void {
        this.resetAll();
        if (this.host.isEnabled()) this.setState('listening');
    }

    onMeetingStop(): void {
        if (this.automaticAnswerInFlight && !this.dispatchPreparing) {
            this.host.cancelAutomaticAnswer('interviewer_resumed');
        }
        this.resetAll();
        this.setState('idle');
    }

    /** The engine reported idle (`mode_changed → idle`). */
    onEngineIdle(): void {
        if (this.dispatchPreparing) return;
        this.clearMicBargeIn();
        if (this.automaticAnswerInFlight) {
            this.automaticAnswerInFlight = false;
            this.emit({ name: 'auto_answer_completed', questionId: this.current?.question.id });
        }
        if (this.state === 'answering') this.setState(this.queue.depth() ? 'queued' : 'listening');
        this.tryDequeue();
    }

    setThresholds(thresholds: AutoAnswerThresholds): void { this.thresholds = thresholds; }
    getThresholds(): AutoAnswerThresholds { return this.thresholds; }
    /** The user pressed the What-to-Answer hotkey / clicked: whatever was offered is committed by them. */
    onManualAnswerStarted(): void {
        if (this.automaticAnswerInFlight && !this.dispatchPreparing) {
            this.host.cancelAutomaticAnswer('user_barge_in');
        }
        this.dispatchCancellation?.abort('manual_answer');
        this.dispatchCancellation = null;
        this.dispatchPreparing = false;
        this.automaticAnswerInFlight = false;
        ++this.evaluation;
        this.clearHold();
        this.queue.clear();
        this.stopRetry();
        this.retractOffer('committed');
        this.setState('listening');
    }
    /** Test/diagnostic visibility. */
    getActiveOffer(): AutoAnswerQuestion | null { return this.activeOffer?.question ?? null; }
    setPace(pace: AutoAnswerPace): void { this.turns.setPace(pace); }
    getPace(): AutoAnswerPace { return this.turns.getPace(); }
    getState(): AutoAnswerState { return this.state; }
    getCurrentQuestion(): AutoAnswerQuestion | null { return this.current?.question ?? null; }
    /** Test/diagnostic visibility. */
    queueDepth(): number { return this.queue.depth(); }
    isHolding(): boolean { return this.holdTimer !== null; }

    // ── inputs ────────────────────────────────────────────────────────────

    /** Every transcript segment (any speaker, partial or final). */
    ingest(segment: TranscriptSegment): void {
        if (!this.host.isEnabled()) return;
        if (!this.host.isMeetingActive()) return;
        if (this.state === 'idle') this.setState('listening');
        // main.ts suppresses proven speaker echoes before forwarding finals.
        // A real candidate final can confirm barge-in without waiting on VAD.
        if (segment.speaker === 'user' && segment.final && (segment.text ?? '').trim()) {
            this.cancelForUserBargeIn();
            const words = wordCount(segment.text ?? '');
            this.userWordsSinceInterviewer += words;
            if (this.droppedForUser) this.droppedForUser.words += words;
        }
        if (segment.speaker === 'interviewer' && (segment.text ?? '').trim()) {
            if (segment.final) this.userWordsSinceInterviewer = 0;
            this.cancelRhetoricalHold();
        }
        // Candidate speech is deliberately context-only. TurnManager still sees
        // it so it can close/cancel an interviewer turn, but it must never create
        // an automatic generation request. The renderer's explicit
        // "Continue my answer" action owns that separate path.
        this.turns.ingest(segment, this.host.meetingGeneration());
    }

    onSpeechEdge(edge: SpeechEdge): void {
        if (!this.host.isEnabled()) return;
        const significance = this.channels.noteEdge(edge);
        if (edge.channel === 'interviewer') {
            if (edge.speaking) {
                if (this.dispatchPreparing) {
                    this.dispatchCancellation?.abort('interviewer_resumed');
                    this.dispatchCancellation = null;
                    this.dispatchPreparing = false;
                    this.automaticAnswerInFlight = false;
                    this.setState('listening');
                }
                this.interviewerSpeechStartedAt = edge.atMs;
                this.turns.onSpeechStarted('interviewer', edge.atMs);
                this.cancelRhetoricalHold();
            } else {
                this.turns.onSpeechEnded('interviewer', edge.atMs);
                this.consultPredictor(edge.atMs);
            }
            return;
        }
        if (!edge.speaking) { this.armFalseBargeInRecovery(); return; }
        if (this.droppedForUser?.timer) { this.clock.clearTimeout(this.droppedForUser.timer); this.droppedForUser.timer = null; }
        // 'overlap' (the user began while the interviewer was still talking) is
        // a hold for the channel gate at dispatch time, never a cancellation.
        if (significance !== 'user_speech') return;
        if (this.automaticAnswerInFlight && this.micBargeInTimer === null) {
            // Mic VAD precedes transcript-level echo reconciliation. Do not
            // destroy a useful answer for laptop-speaker leakage or a short
            // residual edge; sustained real speech still cancels promptly.
            const question = this.current;
            this.micBargeInTimer = this.clock.setTimeout(() => {
                this.micBargeInTimer = null;
                if (this.current === question && this.channels.isUserSpeaking()
                    && !this.channels.didCurrentUserSpeechStartInOverlap()) {
                    this.cancelForUserBargeIn();
                }
            }, MIC_ECHO_RECONCILIATION_MS);
        }
        // The user is answering: whatever is held, queued or offered is theirs now.
        if (this.activeOffer) this.retractOffer('user_answering');

        // A provider endpoint can commit a question while asynchronous dedup
        // is still running. Remember this start even when no hold/queue exists
        // yet, otherwise the delayed decision can fire after the user finishes.
        // Keep the short echo window: laptop-speaker leakage may be proved by
        // the transcript matcher a few hundred milliseconds after the VAD edge.
        if (this.current && this.state === 'question_complete') {
            const committed = this.current;
            const echoGraceRemaining = MIC_ECHO_RECONCILIATION_MS - (edge.atMs - committed.committedAt);
            if (echoGraceRemaining > 0) {
                ++this.evaluation; // invalidate an in-progress async dedup
                this.clearHold();
                this.holdTimer = this.clock.setTimeout(() => {
                    this.holdTimer = null;
                    if (this.current !== committed) return;
                    if (this.channels.isUserSpeaking() && !this.channels.didCurrentUserSpeechStartInOverlap()) {
                        this.dropPendingForUser(committed);
                        return;
                    }
                    this.evaluate(++this.evaluation);
                }, echoGraceRemaining);
                return;
            }
            this.dropPendingForUser(committed);
            return;
        }
        if (this.holdTimer !== null || this.queue.depth() > 0) {
            if (this.current) this.rememberDroppedForUser(this.current);
            ++this.evaluation;
            this.clearHold();
            const dropped = this.queue.depth();
            this.queue.clear();
            this.stopRetry();
            this.turns.markDispatched();
            this.skip('user_answering', this.current?.question, { queueDepth: dropped });
            this.setState('listening');
        }
        // A candidate still accumulating is the interviewer's; the turn manager keeps it.
    }

    /** Provider endpoint signals (Phase 5 adapters). */
    onProviderEndpoint(event: TranscriptEndpointEvent): void {
        if (!this.host.isEnabled()) return;
        this.turns.onProviderEndpoint(event);
    }

    /** Reconcile an early mic VAD edge after transcript-level echo proof. */
    onConfirmedMicEcho(atMs: number): void {
        if (!this.host.isEnabled()) return;
        this.clearMicBargeIn();
        this.channels.suppressConfirmedUserEcho(atMs);
    }

    private clearMicBargeIn(): void {
        if (this.micBargeInTimer !== null) this.clock.clearTimeout(this.micBargeInTimer);
        this.micBargeInTimer = null;
    }

    private cancelForUserBargeIn(): void {
        this.clearMicBargeIn();
        if (!this.automaticAnswerInFlight) return;
        const pendingDispatch = this.dispatchCancellation !== null && !this.dispatchCancellation.signal.aborted;
        this.dispatchCancellation?.abort('user_barge_in');
        this.dispatchCancellation = null;
        this.dispatchPreparing = false;
        const cancelledStream = this.host.cancelAutomaticAnswer('user_barge_in');
        if (!pendingDispatch && !cancelledStream) return;
        this.automaticAnswerInFlight = false;
        this.emit({ name: 'auto_answer_cancelled', questionId: this.current?.question.id, skipReason: 'user_barge_in' });
        this.setState('listening');
    }

    // ── pipeline ──────────────────────────────────────────────────────────

    private onRevision(candidate: AutoAnswerCandidate): void {
        // The held question is being extended (the interviewer kept talking):
        // its pending decision is stale — the revision re-commits it whole.
        // A trailing fragment held open (possible_question + holdTimer) is extended the same way.
        if ((this.state === 'question_complete' || this.state === 'possible_question') && this.current && candidate.startedAt === this.currentStartedAt) {
            ++this.evaluation;
            this.clearHold();
            this.setState('possible_question');
        }
        if (this.state === 'listening' || this.state === 'idle') this.setState('possible_question');
        // Keep the engine's speculative prefetch keyed to this candidate.
        const id = this.idFor(candidate);
        this.host.noteCandidate?.(id, candidate.generation);
        if (this.modelOwnsSemantics && this.state === 'possible_question' && wordCount(candidate.text) >= 4) {
            this.setState('speculating');
            this.emit({
                name: 'auto_answer_speculative', questionId: id,
                questionConfidence: 1, answerability: 1,
                dialogueAct: 'live_moment', candidateWordCount: wordCount(candidate.text),
            });
        } else if (this.state === 'possible_question' && candidate.text.trim()) {
            const scores = this.safeScore(candidate, id);
            if (scores && scores.answerability >= this.thresholds.speculationThreshold) {
                this.setState('speculating');
                this.emit({
                    name: 'auto_answer_speculative', questionId: id,
                    questionConfidence: scores.questionConfidence, answerability: scores.answerability,
                    dialogueAct: scores.dialogueAct, candidateWordCount: wordCount(candidate.text),
                });
            }
        }
    }

    private onEndpointEvent(event: TranscriptEndpointEvent): void {
        if (event.type === 'partial' || event.type === 'segment_final') return;
        this.emit({ name: 'auto_answer_endpoint', endpointSource: event.type === 'speech_started' ? 'vad' : event.type === 'speech_final' ? 'speech_final' : event.type === 'utterance_end' ? 'utterance_end' : 'provider' });
    }

    private onCommit(candidate: AutoAnswerCandidate): void {
        const now = this.clock.now();
        // The generation the accumulation STARTED under: a stop→start inside
        // the quiet window must read as stale at dispatch (V2 §28).
        const meetingGeneration = candidate.meetingGeneration ?? this.host.meetingGeneration();
        const id = this.idFor(candidate);
        this.clearHold();
        if (this.droppedForUser && this.droppedForUser.committed.candidate.startedAt !== candidate.startedAt) this.forgetDroppedForUser();
        // Each commit — a new question or a longer revision of the held one — gets
        // its own hold budget. It used to be reset only on dispatch, so a
        // revision inherited an exhausted budget and was dropped as incomplete.
        this.channels.resetHold();
        // The interviewer moved on: a standing offer for an OLDER question is stale.
        if (this.activeOffer && this.activeOffer.question.id !== id) this.retractOffer('topic_change');

        let decision;
        try {
            decision = this.modelOwnsSemantics
                ? { action: 'answer' as const, reason: 'model_owned_live_moment', question: this.buildLiveMomentQuestion(candidate, id, meetingGeneration) }
                : this.detector.detect({
                    candidate,
                    recentTurns: this.turnsBefore(candidate),
                    endpointSource: candidate.endpointSource,
                    punctuationSource: candidate.punctuationSource,
                    questionId: id,
                    candidateGeneration: candidate.generation,
                    meetingGeneration,
                    now,
                });
        } catch (err) {
            this.host.log?.(`[AutoAnswer] detector failed: ${(err as Error)?.message ?? err}`);
            return;
        }
        const question = decision.question!;
        this.emit({
            name: 'auto_answer_candidate', questionId: id, provider: candidate.sttProvider,
            dialogueAct: question.dialogueAct, questionConfidence: question.confidence,
            completionConfidence: question.completionConfidence, answerability: question.answerability,
            endpointSource: question.endpointSource, candidateWordCount: wordCount(candidate.text),
            msFromLastSpeechToDecision: this.msFromSpeechEnd(candidate, now),
        });

        // Live 2026-10-20 (real audio): "So, tell me about..." — a 1.2 s pause —
        // "How would you handle a model that starts hallucinating…?" The model-owned
        // path skips the detector, so the fragment was answered on its own (with the
        // previous question's story) 6.5 s before the real question. Hold a
        // trailing-off final open so the rest glues on; if nothing follows within
        // CANDIDATE_GAP_MS, answer it as it stands.
        if (this.modelOwnsSemantics && isTrailingFragment(candidate.text)) {
            this.current = { question, candidate, committedAt: now };
            this.currentStartedAt = candidate.startedAt;
            this.turns.holdForInterviewer();
            this.setState('possible_question');
            this.emit({ name: 'auto_answer_decision', questionId: id, action: 'wait', skipReason: 'incomplete' });
            this.holdTimer = this.clock.setTimeout(() => {
                this.holdTimer = null;
                if (this.current?.candidate !== candidate) return;
                this.setState('question_complete');
                this.evaluate(++this.evaluation);
            }, CANDIDATE_GAP_MS);
            return;
        }
        if (decision.action === 'wait' && decision.reason === 'incomplete') {
            // Not finished: the turn manager's revision window will extend it.
            this.current = { question, candidate, committedAt: now };
            this.currentStartedAt = candidate.startedAt;
            this.turns.holdOpen();
            this.setState('possible_question');
            this.emit({ name: 'auto_answer_decision', questionId: id, action: 'wait', skipReason: 'incomplete' });
            return;
        }
        if (decision.action === 'ignore') {
            this.current = { question, candidate, committedAt: now };
            this.currentStartedAt = candidate.startedAt;
            this.turns.markDispatched(); // an ignored statement is closed; the next final is a new candidate
            this.skip(decision.reason as AutoAnswerSkipReason, question);
            this.setState('listening');
            return;
        }

        this.current = { question, candidate, committedAt: now };
        this.currentStartedAt = candidate.startedAt;
        this.setState('question_complete');
        this.evaluate(++this.evaluation);
    }

    /**
     * Dedup → policy → channel gate → dispatch/hold/queue. The cheap dedup
     * layers decide synchronously (deterministic timing); only an ambiguous
     * pair awaits the embedder, after which the generation token is re-checked.
     */
    private evaluate(token: number): void {
        const committed = this.current;
        if (!committed) return;
        const { question } = committed;

        let cheap;
        try { cheap = this.dedup.checkCheap(question.text); } catch { cheap = { duplicate: false, layer: 'none' } as const; }
        if (cheap !== 'ambiguous') {
            if (cheap.duplicate) this.emit({ name: 'auto_answer_deduplicated', questionId: question.id, skipReason: 'duplicate' });
            this.decide(committed, cheap.duplicate);
            return;
        }
        void (async () => {
            let duplicate = false;
            try {
                const verdict = await this.dedup.check(question.id, question.text);
                duplicate = verdict.duplicate;
            } catch { /* dedup must never block a decision */ }
            if (token !== this.evaluation || this.current !== committed) return; // superseded while awaiting
            if (duplicate) this.emit({ name: 'auto_answer_deduplicated', questionId: question.id, skipReason: 'duplicate' });
            this.decide(committed, duplicate);
        })();
    }

    private decide(committed: Committed, duplicate: boolean): void {
        const { question } = committed;
        const now = this.clock.now();
        const policy = evaluateAutoAnswerPolicy({
            enabled: this.host.isEnabled(),
            meetingActive: this.host.isMeetingActive(),
            generationAtCommit: question.meetingGeneration,
            generationNow: this.host.meetingGeneration(),
            question,
            engineAccepting: this.host.engineAccepting(),
            manualAnswerActive: this.host.manualAnswerActive(),
            automaticAnswerActive: this.automaticAnswerInFlight,
            duplicate,
            lastAnsweredText: this.lastDispatchedText,
            queueDepth: this.queue.depth(),
            maxQueueDepth: MAX_QUEUE_DEPTH,
            userChannelClear: !this.channels.isUserSpeaking(),
            thresholds: this.thresholds,
        });
        this.emit({ name: 'auto_answer_decision', questionId: question.id, action: policy.action, skipReason: policy.reason === 'ok' ? undefined : policy.reason, answerability: question.answerability });

        switch (policy.action) {
            case 'silent':
                this.turns.markDispatched();
                this.skip(policy.reason as AutoAnswerSkipReason, question);
                this.setState('listening');
                return;
            case 'offer':
                this.turns.markDispatched();
                this.dedup.remember({ id: question.id, text: question.text, committedAt: now, meetingGeneration: question.meetingGeneration });
                this.showOffer(question);
                this.setState('listening');
                return;
            case 'queue': {
                const evicted = this.queue.enqueue(question, now);
                if (evicted) this.skip('pending_superseded', evicted.question);
                this.emit({ name: 'auto_answer_queued', questionId: question.id, queueDepth: this.queue.depth() });
                this.setState('queued');
                this.startRetry();
                return;
            }
            case 'wait':
                if (policy.reason === 'incomplete') { this.setState('possible_question'); return; }
                this.gateAndDispatch(committed);
                return;
            case 'auto':
                this.gateAndDispatch(committed);
                return;
            case 'speculate':
                return;
        }
    }

    /** The dual-channel gate, then the rhetorical hold: dispatch now, hold, or drop. */
    private gateAndDispatch(committed: Committed): void {
        const now = this.clock.now();
        const userStartedAt = this.channels.getLastUserStartedAt();
        const unresolvedUserSpeech = this.channels.isUserSpeaking()
            && !this.channels.didCurrentUserSpeechStartInOverlap();
        const userStartedAfterQuestion = userStartedAt !== null
            && userStartedAt >= committed.candidate.lastUpdatedAt
            && !this.channels.didCurrentUserSpeechStartInOverlap();
        // Speaker leakage can trip the mic VAD before the interviewer FINAL
        // reaches us. In that ordering, userStartedAt predates
        // candidate.lastUpdatedAt, so the old `userStartedAfterQuestion` guard
        // skipped reconciliation and dropped the question milliseconds before
        // the transcript echo matcher proved it was the same speaker audio.
        // Give every unresolved mic edge present at commit one bounded grace
        // window. A real candidate response is still dropped after 800 ms;
        // confirmed leakage is cleared by onConfirmedMicEcho in the meantime.
        const echoGraceStartedAt = userStartedAfterQuestion && userStartedAt !== null
            ? Math.max(userStartedAt, committed.committedAt)
            : committed.committedAt;
        const echoGraceRemaining = unresolvedUserSpeech
            ? MIC_ECHO_RECONCILIATION_MS - (now - echoGraceStartedAt)
            : 0;
        if (unresolvedUserSpeech && echoGraceRemaining > 0) {
            this.clearHold();
            this.holdTimer = this.clock.setTimeout(() => {
                this.holdTimer = null;
                if (this.current !== committed) return;
                this.decide(committed, false);
            }, echoGraceRemaining);
            return;
        }
        if (userStartedAfterQuestion) {
            this.dropPendingForUser(committed);
            return;
        }
        const verdict = this.channels.verdict(now);
        if (verdict.kind === 'drop') {
            if (verdict.reason === 'user_answering') this.rememberDroppedForUser(committed);
            this.turns.markDispatched();
            this.skip(verdict.reason, committed.question);
            this.setState('listening');
            return;
        }
        if (verdict.kind === 'hold') {
            if (this.channels.isInterviewerSpeaking()) this.turns.holdForInterviewer();
            this.clearHold();
            this.holdTimer = this.clock.setTimeout(() => {
                this.holdTimer = null;
                if (this.current !== committed) return; // a newer commit owns the slot
                this.decide(committed, false);
            }, verdict.holdMs);
            return;
        }
        // Post-commit rhetorical hold (V3 Amendment 3), measured from the last
        // evidence of interviewer activity — the later of the VAD end and the
        // last transcript update — so a quiet-window commit (already ≥ 1100 ms
        // past that) pays nothing and only an instant endpoint commit waits.
        // A confident provider speech_final already paid its VAD silence and
        // the turn-manager confirmation. Do not start a second rhetorical wait
        // from the delayed final transcript. Resumes still cancel pending work;
        // low-confidence endpoints retain the conservative hold.
        const confirmedProviderSilence = committed.candidate.endpointSource === 'speech_final'
            && (committed.candidate.endpointConfidence ?? 0) >= 0.90;
        const endedAt = Math.max(this.channels.getLastInterviewerEndedAt() ?? 0, committed.candidate.lastUpdatedAt);
        const rhetoricalRemaining = confirmedProviderSilence ? 0
            : RHETORICAL_HOLD_MS_BY_PACE[this.turns.getPace()] - (now - endedAt);
        if (rhetoricalRemaining > 0) {
            this.clearHold();
            this.rhetoricalHold = true;
            this.holdTimer = this.clock.setTimeout(() => {
                this.holdTimer = null;
                this.rhetoricalHold = false;
                if (this.current !== committed) return;
                this.decide(committed, false);
            }, rhetoricalRemaining);
            return;
        }
        this.dispatch(committed);
    }

    /** The interviewer resumed inside the rhetorical hold: the question was not for us (yet). */
    private cancelRhetoricalHold(): void {
        if (!this.rhetoricalHold || this.holdTimer === null) return;
        this.clearHold();
        this.rhetoricalHold = false;
        const q = this.current?.question;
        this.skip('rhetorical', q);
        // The commit stays undispatched, so a continuation revises it in place
        // and a self-answer ("…? Because hot keys.") is re-judged as rhetorical.
        this.turns.holdOpen();
        this.setState('possible_question');
    }

    /** Ask the local TurnPredictor about this silence (Tier 2). Audio predictors answer via subscribe(). */
    private consultPredictor(atMs: number): void {
        if (!this.predictor) return;
        try {
            if (isAsyncPredictor(this.predictor)) this.predictor.onInterviewerSpeechStop(atMs);
            const candidate = this.turns.getCandidate();
            const prediction = this.predictor.predict({
                partialTranscript: candidate?.text ?? '',
                recentTranscript: this.turnsBefore(candidate ?? { text: '', segments: [], startedAt: atMs, lastUpdatedAt: atMs, generation: 0, endpointSource: 'vad' }),
                speechDurationMs: this.interviewerSpeechStartedAt !== null ? Math.max(0, atMs - this.interviewerSpeechStartedAt) : 0,
                silenceMs: 0,
            });
            if (prediction) this.turns.onLocalPrediction(prediction.pEndpoint);
        } catch { /* the predictor must never break the deterministic path (V2 §38) */ }
    }

    private dispatch(committed: Committed): void {
        const { question } = committed;
        const now = this.clock.now();
        // Generation guards (V2 §46): meeting, question identity, candidate generation.
        if (question.meetingGeneration !== this.host.meetingGeneration()) { this.skip('stale_generation', question); return; }
        if (this.current !== committed) { this.skip('stale_generation', question); return; }
        if (!this.host.isMeetingActive()) { this.skip('meeting_inactive', question); return; }

        question.committedAt = now;
        if (this.activeOffer) this.retractOffer('committed');
        this.lastDispatchedText = question.text;
        this.dedup.remember({ id: question.id, text: question.text, committedAt: now, meetingGeneration: question.meetingGeneration });
        this.turns.markDispatched();
        this.channels.resetHold();
        this.emit({
            name: 'auto_answer_committed', questionId: question.id, dialogueAct: question.dialogueAct,
            answerability: question.answerability, endpointSource: question.endpointSource,
            msFromLastSpeechToDecision: this.msFromSpeechEnd(committed.candidate, now), queueDepth: this.queue.depth(),
        });
        this.dispatchWithReuse(committed);
    }

    /**
     * Speculative reuse keyed by questionId (synchronous), else embedding
     * cosine (V3 Amendment 6, awaits the embedder and re-checks staleness),
     * else the engine's own Jaccard fallback decides.
     */
    private dispatchWithReuse(committed: Committed): void {
        const { question } = committed;
        let snap: SpeculativeSnapshot | undefined;
        try { snap = this.host.speculativeSnapshot?.(); } catch { snap = undefined; }
        if (snap?.questionId && snap.questionId === question.id) { this.callDispatch(question, true); return; }
        if (!snap?.text || !snap.questionId) { this.callDispatch(question, false); return; }
        const { questionId: snapId, text: snapText } = snap;
        void (async () => {
            let reuse = false;
            try {
                const cos = await this.dedup.similarity(snapId, snapText, question.id, question.text);
                reuse = cos !== null && cos >= REUSE_THRESHOLD;
            } catch { reuse = false; }
            if (this.current !== committed || question.meetingGeneration !== this.host.meetingGeneration()) return; // stale after await
            this.callDispatch(question, reuse);
        })();
    }

    private callDispatch(question: AutoAnswerQuestion, reuseSpeculative: boolean): void {
        // In-flight is marked HERE, at the real dispatch, never before an await:
        // a question dropped as stale after the embedder resolves must not
        // leave the controller believing an answer is streaming.
        this.automaticAnswerInFlight = true;
        this.dispatchCancellation?.abort('superseded');
        const cancellation = new AbortController();
        this.dispatchCancellation = cancellation;
        this.dispatchPreparing = true;
        this.setState('answering');
        try {
            const pending = this.host.dispatch(question, {
                reuseSpeculative, signal: cancellation.signal,
                onStarted: () => {
                    if (this.dispatchCancellation === cancellation) this.dispatchPreparing = false;
                },
            });
            if (pending && typeof pending.then === 'function') {
                void pending.catch((err) => {
                    this.host.log?.(`[AutoAnswer] dispatch failed: ${(err as Error)?.message ?? err}`);
                }).finally(() => {
                    if (this.dispatchCancellation !== cancellation) return;
                    this.dispatchPreparing = false;
                    this.onEngineIdle();
                });
            } else {
                this.dispatchPreparing = false;
            }
        } catch (err) {
            this.host.log?.(`[AutoAnswer] dispatch failed: ${(err as Error)?.message ?? err}`);
            this.automaticAnswerInFlight = false;
            cancellation.abort('dispatch_failed');
            this.dispatchCancellation = null;
            this.dispatchPreparing = false;
            this.setState('listening');
        }
    }

    private msFromSpeechEnd(candidate: AutoAnswerCandidate, now: number): number {
        const nativeSpeechEnd = this.channels.getLastInterviewerEndedAt();
        const basis = nativeSpeechEnd !== null
            && nativeSpeechEnd >= candidate.startedAt
            && nativeSpeechEnd <= now
            ? nativeSpeechEnd
            : candidate.lastUpdatedAt;
        return Math.max(0, now - basis);
    }

    private tryDequeue(): void {
        const now = this.clock.now();
        for (const dropped of this.queue.evictStale(this.host.meetingGeneration(), now)) {
            this.skip('pending_expired', dropped.question);
        }
        const head = this.queue.peek();
        if (!head) { this.stopRetry(); return; }
        if (this.automaticAnswerInFlight || !this.host.engineAccepting() || this.host.manualAnswerActive()) return;
        // Only the CURRENT question may leave the queue: the interviewer has
        // moved past anything else.
        this.queue.dequeue(now);
        if (!this.current || this.current.question.id !== head.question.id) {
            this.skip('pending_superseded', head.question);
            this.tryDequeue();
            return;
        }
        this.stopRetry();
        this.gateAndDispatch(this.current);
    }

    // ── plumbing ──────────────────────────────────────────────────────────

    private idFor(candidate: AutoAnswerCandidate): string {
        if (this.current && this.currentStartedAt === candidate.startedAt) return this.current.question.id;
        if (this.pendingId && this.pendingIdStartedAt === candidate.startedAt) return this.pendingId;
        this.pendingId = `${this.host.meetingGeneration()}-q${++this.questionSequence}`;
        this.pendingIdStartedAt = candidate.startedAt;
        return this.pendingId;
    }
    private pendingId: string | null = null;
    private pendingIdStartedAt: number | null = null;
    /** A question dropped for the user's speech, kept until that speech proves to be an answer. */
    private droppedForUser: { committed: Committed; words: number; timer: ClockTimer | null } | null = null;
    /** Words in the user's finals since the interviewer's last final — an answer can be transcribed before the drop. */
    private userWordsSinceInterviewer = 0;

    private rememberDroppedForUser(committed: Committed): void {
        this.forgetDroppedForUser();
        this.droppedForUser = { committed, words: this.userWordsSinceInterviewer, timer: null };
    }

    private forgetDroppedForUser(): void {
        if (this.droppedForUser?.timer) this.clock.clearTimeout(this.droppedForUser.timer);
        this.droppedForUser = null;
    }

    /** The user's speech ended: if it never became a real answer, answer the dropped question. */
    private armFalseBargeInRecovery(): void {
        const dropped = this.droppedForUser;
        if (!dropped) return;
        if (dropped.timer) this.clock.clearTimeout(dropped.timer);
        dropped.timer = this.clock.setTimeout(() => {
            dropped.timer = null;
            if (this.droppedForUser !== dropped || this.channels.isUserSpeaking()) return;
            this.droppedForUser = null;
            if (dropped.words >= FALSE_BARGE_IN_MIN_WORDS) return;
            if (this.current && this.current !== dropped.committed) return; // the interviewer moved on
            this.host.log?.(`[AutoAnswer] recovered: ${dropped.committed.question.id} (no answer from the user)`);
            // That mic speech was not an answer: clear it like confirmed echo so
            // the gate does not drop the question for it a second time.
            this.channels.suppressConfirmedUserEcho(this.clock.now());
            this.channels.resetHold(); // a fresh decision gets a fresh hold budget
            this.current = dropped.committed;
            this.currentStartedAt = dropped.committed.candidate.startedAt;
            this.setState('question_complete');
            this.evaluate(++this.evaluation);
        }, FALSE_BARGE_IN_RECOVERY_MS);
    }

    private safeScore(candidate: AutoAnswerCandidate, id: string) {
        try {
            return scoreCandidate({
                candidate, recentTurns: this.turnsBefore(candidate), questionId: id,
                candidateGeneration: candidate.generation, meetingGeneration: this.host.meetingGeneration(), now: this.clock.now(),
            });
        } catch { return null; }
    }

    /**
     * The hot window WITHOUT the candidate's own finals (they are already in
     * the session by commit time and would otherwise appear twice when the
     * detector appends the reconstructed utterance as the last turn).
     */
    private turnsBefore(candidate: AutoAnswerCandidate): TranscriptTurn[] {
        let turns: TranscriptTurn[];
        try { turns = this.host.recentTurns() ?? []; } catch { return []; }
        const cutoff = candidate.segments[0]?.timestamp ?? candidate.startedAt;
        return turns.filter(t => !(t.role === 'interviewer' && t.timestamp >= cutoff));
    }

    private skip(reason: AutoAnswerSkipReason, question?: AutoAnswerQuestion, extra: Partial<AutoAnswerTelemetryEvent> = {}): void {
        this.emit({ name: 'auto_answer_ignored', questionId: question?.id, skipReason: reason, dialogueAct: question?.dialogueAct, answerability: question?.answerability, ...extra });
        this.host.log?.(`[AutoAnswer] skipped: ${reason}${question ? ` (${question.id})` : ''}`);
    }

    private emit(partial: Omit<AutoAnswerTelemetryEvent, 'meetingGeneration'>): void {
        try {
            this.host.telemetry?.({ meetingGeneration: this.host.meetingGeneration(), state: this.state, ...partial });
        } catch { /* telemetry must never break the pipeline */ }
    }

    private setState(next: AutoAnswerState): void {
        this.state = next;
    }

    private clearHold(): void {
        if (this.holdTimer !== null) { this.clock.clearTimeout(this.holdTimer); this.holdTimer = null; }
        this.rhetoricalHold = false;
    }

    private dropPendingForUser(committed: Committed): void {
        this.rememberDroppedForUser(committed);
        ++this.evaluation;
        this.clearHold();
        const dropped = this.queue.depth();
        this.queue.clear();
        this.stopRetry();
        this.turns.markDispatched();
        this.skip('user_answering', committed.question, { queueDepth: dropped });
        this.setState('listening');
    }

    private showOffer(question: AutoAnswerQuestion): void {
        if (this.activeOffer) this.retractOffer('replaced');
        const timer = this.clock.setTimeout(() => {
            if (this.activeOffer?.question.id === question.id) this.retractOffer('expired');
        }, OFFER_TTL_MS);
        this.activeOffer = { question, timer };
        this.emit({ name: 'auto_answer_offered', questionId: question.id, answerability: question.answerability, dialogueAct: question.dialogueAct });
        try { this.host.offer?.(question); } catch (err) { this.host.log?.(`[AutoAnswer] offer failed: ${(err as Error)?.message ?? err}`); }
    }

    private retractOffer(reason: OfferRetractReason): void {
        const offer = this.activeOffer;
        if (!offer) return;
        this.activeOffer = null;
        this.clock.clearTimeout(offer.timer);
        this.emit({ name: 'auto_answer_cancelled', questionId: offer.question.id, action: 'offer', skipReason: reason === 'user_answering' ? 'user_answering' : undefined });
        try { this.host.retractOffer?.(offer.question.id, reason); } catch { /* never break the pipeline */ }
    }

    /** Release the predictor subscription (tests / teardown). */
    dispose(): void {
        this.unsubscribePredictor?.();
        this.unsubscribePredictor = null;
        this.resetAll();
    }

    private startRetry(): void {
        this.stopRetry();
        this.retryTimer = this.clock.setTimeout(() => {
            this.retryTimer = null;
            this.tryDequeue();
            if (this.queue.depth() > 0) this.startRetry();
        }, QUEUE_RETRY_MS);
    }

    private stopRetry(): void {
        if (this.retryTimer !== null) { this.clock.clearTimeout(this.retryTimer); this.retryTimer = null; }
    }

    private resetAll(): void {
        this.forgetDroppedForUser();
        this.userWordsSinceInterviewer = 0;
        this.dispatchCancellation?.abort('meeting_stop');
        this.dispatchCancellation = null;
        this.dispatchPreparing = false;
        this.clearMicBargeIn();
        if (this.activeOffer) this.retractOffer('meeting_stop');
        this.turns.reset();
        this.clearHold();
        this.stopRetry();
        this.queue.clear();
        this.dedup.clear();
        this.channels.reset();
        this.current = null;
        this.currentStartedAt = null;
        this.pendingId = null;
        this.pendingIdStartedAt = null;
        this.lastDispatchedText = null;
        this.automaticAnswerInFlight = false;
        this.questionSequence = 0;
        this.evaluation++;
    }

    private buildLiveMomentQuestion(
        candidate: AutoAnswerCandidate,
        id: string,
        meetingGeneration: number,
    ): AutoAnswerQuestion {
        return {
            id,
            text: candidate.text.trim(),
            confidence: 1,
            answerability: 1,
            completionConfidence: candidate.endpointConfidence ?? 0.9,
            dialogueAct: 'live_moment',
            isFollowUp: false,
            followUpTarget: '',
            startedAt: candidate.startedAt,
            lastUpdatedAt: candidate.lastUpdatedAt,
            endpointSource: candidate.endpointSource,
            sourceSegments: candidate.segments.map((segment) => segment.timestamp),
            candidateGeneration: candidate.generation,
            meetingGeneration,
            originSpeaker: 'interviewer',
        };
    }
}

function isAsyncPredictor(p: TurnPredictor | AsyncTurnPredictor): p is AsyncTurnPredictor {
    return typeof (p as AsyncTurnPredictor).subscribe === 'function';
}

function wordCount(text: string): number {
    return text.trim().split(/\s+/).filter(Boolean).length;
}
