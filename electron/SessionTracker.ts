// SessionTracker.ts
// Manages session state, transcript arrays, context windows, and epoch compaction.
// Extracted from IntelligenceManager to decouple state management from LLM orchestration.

import { RecapLLM } from './llm';
import { isVerboseLogging } from './verboseLog';
import type { AttemptId, TurnIdentity } from './llm/turnIdentity';
import { LiveSessionTimeline, type LiveLatencySnapshot, type LiveSessionStatePatch } from './intelligence/live/LiveSessionTimeline';
import { awaitWithAbort } from './utils/awaitWithAbort';

// Canned-fallback phrases that mean the model gave up entirely, not phrases
// that might legitimately appear inside a real answer. Matched only when the
// ENTIRE (trimmed, punctuation-stripped) message consists of one of these —
// never as a substring — so honest answers like "I'm not sure of his exact
// title, but he's on the platform team" are kept in session history instead
// of being silently dropped from contextItems/fullTranscript/history.
// Mirrors the equivalent guard in LLMHelper.processResponse (kept as a
// separate local copy here to avoid a cross-module import for one helper).
const CANNED_FALLBACK_PHRASES = [
    "i'm not sure",
    "it depends",
    "i can't answer",
    "i don't know",
];
function isCannedFallbackPhrase(text: string): boolean {
    const normalized = text.trim().toLowerCase().replace(/^[\s"'.!?]+|[\s"'.!?]+$/g, '');
    return CANNED_FALLBACK_PHRASES.includes(normalized);
}

/**
 * Provenance of a transcript segment (Defect B fix, 2026-08-01). Real spoken
 * audio ('stt') is the ONLY origin that is evidence for meeting memory
 * extraction; typed manual-chat questions, assistant answers, injected system
 * instructions, and test fixtures share this store but must never be mined as
 * things that "happened in the meeting". Optional so old stored segments and
 * un-migrated callers keep working — readers fall back to a documented
 * heuristic (see isMemoryEligibleSegment in intelligence/MeetingMemoryService).
 */
export type TranscriptOrigin = 'stt' | 'manual_chat' | 'assistant' | 'system_instruction' | 'test';

export interface TranscriptSegment {
    marker?: string;
    speaker: string;
    // Optional canonical speaker id from provider diarization (e.g. "speaker_2"). Only set on
    // the remote/system channel when diarization is enabled; the mic channel is always "me".
    // Additive — summary normalization reads it when present, everything else ignores it.
    speakerId?: string;
    text: string;
    timestamp: number;
    final: boolean;
    confidence?: number;
    /** Where this segment came from. Absent = legacy/unknown writer (see TranscriptOrigin). */
    origin?: TranscriptOrigin;
    /** STT provider id that produced this segment (WTA audit F9, additive). */
    sttProvider?: string;
    /** Punctuation provenance (WTA audit F9): 'unavailable' means the provider
     *  never guaranteed punctuation — scoring must treat a missing '?' as
     *  NEUTRAL, not negative. Absent = legacy writer (same neutral treatment). */
    punctuationSource?: import('./llm/punctuationProvenance').PunctuationSource;
}

export interface SuggestionTrigger {
    context: string;
    lastQuestion: string;
    /**
     * Trigger-level confidence that `lastQuestion` is an answerable question.
     * Optional since the Auto Answer V3 campaign: the automatic trigger no
     * longer fabricates a value, and an absent confidence means "defer to the
     * planner's own classifier score" (PlannerDecision falls back to
     * intentResult.confidence).
     */
    confidence?: number;
    /**
     * True when the trigger came from the Auto Answer path rather than a user
     * action. The engine records the resulting generation so a user barge-in
     * can cancel exactly that stream and never a manual What-to-Answer.
     */
    automatic?: boolean;
    // ── Auto Answer V3 identity/quality fields (all optional, V2 §26) ──
    questionId?: string;
    answerability?: number;
    dialogueAct?: string;
    isFollowUp?: boolean;
    endpointSource?: string;
    candidateGeneration?: number;
    /** The controller verified (by id or embedding cosine) that the speculative cache answers THIS question. */
    reuseSpeculative?: boolean;
    /** Just-in-time screen context captured when an automatic answer dispatches. */
    imagePaths?: string[];
    screenContext?: import('./services/screen/ScreenContextService').ScreenContext;
    screenContextIsImplicit?: boolean;
    /** Passive live moments are triggered only by the interviewer channel. */
    liveMomentOrigin?: 'interviewer';
}

// Context item matching Swift ContextManager structure
export interface ContextItem {
    role: 'interviewer' | 'user' | 'assistant';
    text: string;
    timestamp: number;
    origin?: TranscriptOrigin;
    /** STT provider id (WTA audit F9, additive; absent on legacy/assistant items). */
    sttProvider?: string;
    /** Punctuation provenance (WTA audit F9, additive; see TranscriptSegment). */
    punctuationSource?: import('./llm/punctuationProvenance').PunctuationSource;
}

/**
 * Which conversational surface produced/consumes a turn (real-app
 * source-switch repair, 2026-07-14, Phase 9 — surface isolation). Manual chat,
 * What-to-Answer (live suggestions), and meeting auto-answer are DISTINCT
 * conversations that happen to share this session's transcript/meeting
 * context; a turn from one must not silently look like a prior turn of
 * another when resolving a follow-up referent ("what about that?"). Optional
 * (absent = legacy/unknown caller) so this is purely additive — no existing
 * write site is required to change.
 */
export type ConversationSurface = 'manual_chat' | 'what_to_answer' | 'screenshot' | 'meeting_auto_answer' | 'phone_mirror';

export interface AssistantResponse {
    text: string;
    timestamp: number;
    questionContext: string;
    /** Which surface produced this turn. Absent for legacy callers. */
    surface?: ConversationSurface;
}

export class SessionTracker {
    // Context management (mirrors Swift ContextManager)
    private contextItems: ContextItem[] = [];
    private readonly liveTimeline = new LiveSessionTimeline();
    // Grounding-campaign2 fix (H7, 2026-07-17): this eviction bound must be >=
    // the largest `lastSeconds` any live call site actually requests, or
    // getContext(N) silently truncates to whatever this value is regardless of
    // N. Every live caller (IntelligenceEngine.runWhatShouldISay/
    // planSuggestionTrigger, LiveTranscriptBrain's DEFAULT_ANSWER_WINDOW_SECONDS,
    // main.ts's comp-evidence provider) requests 180s — this was hard-coded to
    // 120, so getContext(180) returned only the last ~120s of a 180s window and
    // called it a match. Raised to 180 so the write-side retention actually
    // covers every documented 180s read. Fixture-proven: traces2/... (H7).
    private readonly contextWindowDuration: number = 180; // seconds
    private readonly maxContextItems: number = 500;

    // Last assistant message for follow-up mode
    private lastAssistantMessage: string | null = null;
    // Per-surface last assistant message (Phase 9 surface isolation,
    // 2026-07-14) — populated ADDITIVELY alongside the shared
    // `lastAssistantMessage` above, never replacing it (existing meeting/WTA
    // continuity that intentionally reads the shared field is unaffected).
    // Keyed by ConversationSurface; a surface with no turns yet is simply absent.
    private lastAssistantMessageBySurface: Partial<Record<ConversationSurface, string>> = {};

    // Phase 6 Slice 1 (context-rebuild, 2026-07-25) — TurnIdentity write guard.
    // Tracks, PER SURFACE (mirroring lastAssistantMessageBySurface above — a
    // newer commit on one surface must never reject an un-superseded write on
    // a different surface), the highest AttemptId that has already committed
    // an addAssistantMessage write. attemptId is minted from a single
    // globally-monotonic counter (ipcHandlers.ts's `_chatStreamId`), so a
    // strictly SMALLER incoming attemptId is unambiguously stale. Keyed by
    // 'unspecified' for identity-tagged calls that pass no surface. Only
    // consulted when the caller passes `identity` — omitting it (every
    // existing caller, until Slice 1's ipcHandlers.ts wiring lands) is a
    // complete no-op, exactly like `surface` being optional above.
    private lastCommittedAttemptBySurface: Partial<Record<ConversationSurface | 'unspecified', AttemptId>> = {};

    // Temporal RAG: Track all assistant responses in session for anti-repetition
    private assistantResponseHistory: AssistantResponse[] = [];

    // Meeting metadata
    private currentMeetingMetadata: {
        id?: string;
        startedAt?: number;
        title?: string;
        calendarEventId?: string;
        source?: 'manual' | 'calendar';
    } | null = null;

    // Prompt working set may be compacted; the archive remains lossless until Stop.
    private fullTranscript: TranscriptSegment[] = [];
    private transcriptArchive: TranscriptSegment[] = [];
    private fullUsage: any[] = []; // UsageInteraction
    private sessionStartTime: number = Date.now();

    // Rolling summarization: epoch summaries preserve early context when arrays are compacted
    private transcriptEpochSummaries: string[] = [];
    private isCompacting: boolean = false;
    private compactionController: AbortController | null = null;
    private nextCompactionAt = 0;

    // Track interim interviewer segment
    private lastInterimInterviewer: TranscriptSegment | null = null;

    // Detected coding question from transcript or screenshot extraction
    private detectedCodingQuestion: string | null = null;
    private codingQuestionSource: 'screenshot' | 'transcript' | null = null;
    private codingQuestionSetAt: number | null = null;

    // Rolling buffer for multi-segment interviewer question detection
    private recentInterviewerBuffer: { text: string; timestamp: number }[] = [];
    // Only adjacent speech finals can be fragments of one coding prompt. A
    // five-minute window let an old algorithm question contaminate unrelated
    // behavioral/profile turns later in the interview.
    private static readonly INTERVIEWER_BUFFER_WINDOW_MS = 30 * 1000;
    // Screenshot-detected question stays sticky for 3 min before transcript can override
    private static readonly SCREENSHOT_STALE_MS = 3 * 60 * 1000;

    // Reference to RecapLLM for epoch summarization (injected later)
    private recapLLM: RecapLLM | null = null;
    private liveStateRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    private liveStateRefreshInFlight = false;
    private liveStateRefreshController: AbortController | null = null;
    private liveStateDirty = false;
    private liveStateGeneration = 0;
    private finalTurnsSinceLiveStateRefresh = 0;
    private liveStateRefreshFailures = 0;

    // ============================================
    // Configuration
    // ============================================

    public setRecapLLM(recapLLM: RecapLLM | null): void {
        this.recapLLM = recapLLM;
    }

    private scheduleLiveStateRefresh(forceSoon = false): void {
        if (!this.recapLLM) return;
        this.liveStateDirty = true;
        this.liveStateRefreshFailures = 0;
        if (!forceSoon) {
            this.finalTurnsSinceLiveStateRefresh++;
            if (this.finalTurnsSinceLiveStateRefresh < 4) return;
        }
        if (forceSoon && this.liveStateRefreshTimer) {
            clearTimeout(this.liveStateRefreshTimer);
            this.liveStateRefreshTimer = null;
        }
        if (this.liveStateRefreshTimer || this.liveStateRefreshInFlight) return;
        this.queueLiveStateRefresh(forceSoon ? 300 : 1_200);
    }

    private queueLiveStateRefresh(delayMs: number): void {
        if (this.liveStateRefreshTimer || this.liveStateRefreshInFlight) return;
        this.liveStateRefreshTimer = setTimeout(() => {
            this.liveStateRefreshTimer = null;
            void this.refreshLiveSessionState();
        }, delayMs);
        this.liveStateRefreshTimer.unref?.();
    }

    private async refreshLiveSessionState(): Promise<void> {
        if (!this.recapLLM || this.liveStateRefreshInFlight || !this.liveStateDirty) return;
        const generation = this.liveStateGeneration;
        const recap = this.recapLLM;
        const context = this.liveTimeline.formatForModel({ maxEvents: 100, maxChars: 12_000, includeState: false });
        const previous = this.liveTimeline.getState();
        const revision = this.liveTimeline.getRevision();
        this.liveStateDirty = false;
        this.liveStateRefreshInFlight = true;
        const controller = new AbortController();
        this.liveStateRefreshController = controller;
        const deadline = setTimeout(() => controller.abort('live_state_timeout'), 15_000);
        deadline.unref?.();
        this.finalTurnsSinceLiveStateRefresh = 0;
        let failed = false;
        try {
            const patch = await awaitWithAbort(
                recap.generateLiveSessionState(context, previous, controller.signal), controller.signal,
            );
            if (patch && !controller.signal.aborted && generation === this.liveStateGeneration) {
                if (revision === this.liveTimeline.getRevision()) this.liveTimeline.applyStatePatch(patch);
                else this.liveStateDirty = true;
            } else failed = true;
        } catch (error) {
            failed = true;
            console.warn('[SessionTracker] live state refresh failed (non-fatal):', (error as Error)?.message ?? error);
        } finally {
            clearTimeout(deadline);
            if (this.liveStateRefreshController === controller) {
                this.liveStateRefreshController = null;
                this.liveStateRefreshInFlight = false;
                if (generation === this.liveStateGeneration) {
                    if (failed) {
                        this.liveStateDirty = true;
                        this.liveStateRefreshFailures++;
                        // Four background retries, then wait for new evidence instead of billing forever.
                        if (this.liveStateRefreshFailures <= 4) {
                            this.queueLiveStateRefresh(2_000 * 2 ** (this.liveStateRefreshFailures - 1));
                        } else this.finalTurnsSinceLiveStateRefresh = 3;
                    } else {
                        this.liveStateRefreshFailures = 0;
                        if (this.liveStateDirty) this.queueLiveStateRefresh(300);
                    }
                }
            }
        }
    }

    public setMeetingMetadata(metadata: any): void {
        this.currentMeetingMetadata = metadata;
    }

    public getMeetingMetadata() {
        return this.currentMeetingMetadata;
    }

    public clearMeetingMetadata(): void {
        this.currentMeetingMetadata = null;
    }

    // ============================================
    // Coding Question Tracking
    // ============================================

    /**
     * Set the current coding question.
     * Priority rules (avoids stale Q1 blocking Q2 detection in multi-question interviews):
     *  - Screenshot → always stored immediately (explicit user action via Solve)
     *  - Transcript → stored if nothing is known yet, OR if existing question is also from
     *    transcript (newer detection = newer question), OR if screenshot question is stale
     *    (> 3 min old — user likely moved to the next question)
     */
    setCodingQuestion(question: string, source: 'screenshot' | 'transcript'): void {
        const now = Date.now();
        const trimmed = question.trim();
        if (!trimmed) return;

        if (this.detectedCodingQuestion === null) {
            // Nothing stored — accept any source
            this.detectedCodingQuestion = trimmed;
            this.codingQuestionSource = source;
            this.codingQuestionSetAt = now;
            console.log(`[SessionTracker] Coding question stored`, { source, length: trimmed.length });
            return;
        }

        if (source === 'screenshot') {
            // Screenshot always updates immediately (explicit user Solve action)
            this.detectedCodingQuestion = trimmed;
            this.codingQuestionSource = source;
            this.codingQuestionSetAt = now;
            console.log(`[SessionTracker] Coding question updated via screenshot`, { length: trimmed.length });
            return;
        }

        // source === 'transcript'
        const isStale = this.codingQuestionSetAt !== null
            && (now - this.codingQuestionSetAt) > SessionTracker.SCREENSHOT_STALE_MS;
        const canOverride = this.codingQuestionSource === 'transcript' || isStale;

        if (canOverride) {
            this.detectedCodingQuestion = trimmed;
            this.codingQuestionSource = source;
            this.codingQuestionSetAt = now;
            console.log(`[SessionTracker] Coding question updated via transcript`, { source: this.codingQuestionSource, stale: isStale, length: trimmed.length });
        } else {
            console.log(`[SessionTracker] Transcript question ignored — screenshot question is recent (< ${SessionTracker.SCREENSHOT_STALE_MS / 1000}s)`);
        }
    }

    getDetectedCodingQuestion(): { question: string | null; source: 'screenshot' | 'transcript' | null } {
        return { question: this.detectedCodingQuestion, source: this.codingQuestionSource };
    }

    clearCodingQuestion(): void {
        this.detectedCodingQuestion = null;
        this.codingQuestionSource = null;
        this.codingQuestionSetAt = null;
        this.recentInterviewerBuffer = [];
    }

    /**
     * Clear all mode-specific transient context.
     * Called when the user switches modes mid-meeting to prevent the old mode's
     * context (Interviewer Q's, JD context, assistant responses, etc.) from
     * bleeding into the new mode's responses.
     */
    clearSessionContext(): void {
        // A mode switch changes presentation and source policy, not what was
        // said. Preserve human speech and the timestamped live timeline; only
        // mode-owned assistant turns and derived coding state are cleared.
        this.contextItems = this.contextItems.filter((item) => item.role !== 'assistant');
        this.detectedCodingQuestion = null;
        this.codingQuestionSource = null;
        this.codingQuestionSetAt = null;
        this.recentInterviewerBuffer = [];
        this.lastAssistantMessage = null;
        this.assistantResponseHistory = [];
        this.lastInterimInterviewer = null;
        console.log('[SessionTracker] Mode-specific session context cleared');
    }

    /**
     * Heuristic to decide if an interviewer statement looks like a coding question.
     * Requires ≥2 of the signal patterns and minimum length to avoid false positives
     * on casual conversation ("can you implement X?" → yes, "sounds good!" → no).
     */
    private looksLikeCodingQuestion(text: string): boolean {
        return this.codingQuestionSignalCount(text) >= 2;
    }

    private codingQuestionSignalCount(text: string): number {
        if (text.length < 20) return 0;
        const patterns = [
            /\b(implement|write|code|solve|design|build|create)\b/i,
            /\b(given\s+(an?|the)\s+(array|string|list|tree|graph|matrix|number|integer|node|linked list|stack|queue|heap))\b/i,
            /\b(return|find\s+(all|the|a|any)|count|check\s+if|determine|calculate|maximize|minimize|sort)\b/i,
            /\b(function|method|algorithm|data structure|class)\b/i,
            /\b(O\(n\)|time complexity|space complexity|optimal|efficient|brute force)\b/i,
            /\b(two sum|three sum|binary search|dynamic programming|BFS|DFS|palindrome|anagram|substring|subarray|rotation|edge cases?|test cases?|duplicates?)\b/i,
        ];
        return patterns.filter(p => p.test(text)).length;
    }

    // ============================================
    // Context Management
    // ============================================

    /**
     * Add a transcript segment to context.
     * Only stores FINAL transcripts.
     * Returns { role, isRefinementCandidate } so the engine can decide whether to trigger follow-up.
     */
    addTranscript(segment: TranscriptSegment): { role: 'interviewer' | 'user' | 'assistant' } | null {
        const receivedAt = Date.now();
        const liveActor = segment.speaker === 'user'
            ? 'candidate'
            : segment.speaker === 'assistant'
                ? 'assistant'
                : 'interviewer';
        this.liveTimeline.append({
            kind: segment.origin === 'manual_chat' ? 'user_action' : 'transcript',
            actor: liveActor,
            occurredAt: segment.timestamp,
            receivedAt,
            final: segment.final,
            confidence: segment.confidence,
            text: segment.text,
            metadata: {
                ...(segment.origin ? { origin: segment.origin } : {}),
                ...(segment.sttProvider ? { provider: segment.sttProvider } : {}),
                ...(segment.punctuationSource ? { punctuation: segment.punctuationSource } : {}),
            },
        });
        this.liveTimeline.recordLatency('transcript_ingest', Math.max(0, receivedAt - segment.timestamp));

        if (!segment.final) return null;

        const role = this.mapSpeakerToRole(segment.speaker);
        const text = segment.text.trim();

        if (!text) return null;

        // Deduplicate: check if this exact item already exists
        const lastItem = this.contextItems[this.contextItems.length - 1];
        if (lastItem &&
            lastItem.role === role &&
            Math.abs(lastItem.timestamp - segment.timestamp) < 500 &&
            lastItem.text === text) {
            return null;
        }

        this.contextItems.push({
            role,
            text,
            timestamp: segment.timestamp,
            ...(segment.origin ? { origin: segment.origin } : {}),
            // F9 provenance rides along when the seam supplied it (additive;
            // legacy writers leave both undefined = neutral treatment).
            ...(segment.sttProvider ? { sttProvider: segment.sttProvider } : {}),
            ...(segment.punctuationSource ? { punctuationSource: segment.punctuationSource } : {}),
        });

        this.evictOldEntries();

        // Filter out only exact internal system prompts (not broad prefix match)
        // These are injected internally and should not be treated as real transcript
        const knownInternalPrompts = [
            "You are a real-time interview assistant",
            "You are a helper",
        ];
        const isExactInternalPrompt = knownInternalPrompts.some(p => text === p);
        const isContextInjection = text.startsWith("CONTEXT:");
        const isInternalPrompt = isExactInternalPrompt || isContextInjection;

        if (!isInternalPrompt) {
            // Add to session transcript
            this.fullTranscript.push(segment);
            this.transcriptArchive.push(segment);
            // Compact transcript with summarization instead of losing early context
            // Fire-and-forget: sync context; errors are caught internally
            void this.compactTranscriptIfNeeded().catch(e =>
                console.warn('[SessionTracker] compactTranscript error (non-fatal):', e)
            );
            this.scheduleLiveStateRefresh(false);
        }

        return { role };
    }

    /**
     * Add assistant-generated message to context
     */
    addAssistantMessage(
        text: string,
        writeDecision?: { policy?: 'store_conversational_only' | 'store_non_authoritative' | 'do_not_store'; reason?: string; blockedFromSessionTracker?: boolean },
        // Phase 9 surface isolation (2026-07-14): OPTIONAL — absent means the
        // caller hasn't been updated yet, and this write behaves exactly as
        // before (shared lastAssistantMessage / assistantResponseHistory
        // only). Passing a surface additionally populates the per-surface map
        // a same-surface-only reader (getLastAssistantMessage(surface)) can
        // consult, without changing what the shared, cross-surface state sees.
        surface?: ConversationSurface,
        // Phase 6 Slice 1 (context-rebuild, 2026-07-25): OPTIONAL — absent
        // means the caller hasn't been updated yet (every existing caller,
        // today), and this write behaves exactly as before. Passing an
        // identity additionally rejects the write if a newer attempt for the
        // same surface has already committed (see
        // lastCommittedAttemptBySurface above).
        identity?: TurnIdentity,
    ): boolean {
        console.log(`[SessionTracker] addAssistantMessage called`, { length: text.length, policy: writeDecision?.policy || 'store_conversational_only', surface: surface ?? 'unspecified' });

        // TurnIdentity write guard — checked FIRST, before any other filter
        // and before either of this method's two writes, in the SAME
        // synchronous call (this method has no `await`, so nothing can
        // interleave between this check and the writes below — the
        // non-interleavable-block requirement the migration plan calls for
        // falls out of the method already being synchronous, not from any
        // added locking).
        if (identity) {
            const key = surface ?? 'unspecified';
            const lastCommitted = this.lastCommittedAttemptBySurface[key];
            if (lastCommitted != null && identity.attemptId < lastCommitted) {
                console.warn(`[SessionTracker] Rejected stale-attempt assistant message`, {
                    surface: key,
                    attemptId: identity.attemptId,
                    lastCommittedAttemptId: lastCommitted,
                });
                return false;
            }
        }

        if (writeDecision?.policy === 'do_not_store' || writeDecision?.blockedFromSessionTracker) {
            console.warn(`[SessionTracker] Blocked assistant message by write policy`, { reason: writeDecision?.reason || 'unspecified' });
            return false;
        }

        // OpenHelp-style filtering
        if (!text) return false;

        // Prompt System v2 no-action sentinel (2026-08-01): [[NO_ACTION]] is a
        // machine signal, never a message. It must not enter contextItems,
        // fullTranscript (and therefore epoch summaries, DB transcripts, or
        // meeting persistence), lastAssistantMessage, or response history —
        // regardless of which of the ~23 call sites forgot to gate it.
        try {
            const { shouldSuppressModelOutput } = require('./llm/promptSystemV2') as typeof import('./llm/promptSystemV2');
            if (shouldSuppressModelOutput(text)) {
                console.warn(`[SessionTracker] Suppressed no-action sentinel (never stored)`);
                return false;
            }
        } catch { /* non-fatal — fall through to normal filtering */ }

        const cleanText = text.trim();
        if (cleanText.length < 10) {
            console.warn(`[SessionTracker] Ignored short message (<10 chars)`);
            return false;
        }

        if (isCannedFallbackPhrase(cleanText)) {
            console.warn(`[SessionTracker] Ignored fallback message`);
            return false;
        }

        const assistantTimestamp = Date.now();
        this.contextItems.push({
            role: 'assistant',
            text: cleanText,
            timestamp: assistantTimestamp
        });

        // Also add to fullTranscript so it persists in the session history (and summaries)
        const assistantSegment: TranscriptSegment = {
            speaker: 'assistant',
            text: cleanText,
            timestamp: assistantTimestamp,
            final: true,
            confidence: 1.0,
            // Defect B (2026-08-01): assistant answers are NOT meeting evidence.
            // Meeting-memory extraction filters on origin === 'stt'.
            origin: 'assistant'
        };
        this.fullTranscript.push(assistantSegment);
        this.transcriptArchive.push(assistantSegment);

        this.lastAssistantMessage = cleanText;
        if (surface) {
            this.lastAssistantMessageBySurface[surface] = cleanText;
        }
        if (identity) {
            this.lastCommittedAttemptBySurface[surface ?? 'unspecified'] = identity.attemptId;
        }

        // Temporal RAG: Track response history for anti-repetition
        this.assistantResponseHistory.push({
            text: cleanText,
            timestamp: assistantTimestamp,
            questionContext: this.getLastInterviewerTurn() || 'unknown',
            surface,
        });
        this.liveTimeline.append({
            kind: 'assistant_answer',
            actor: 'assistant',
            occurredAt: assistantTimestamp,
            text: cleanText,
            metadata: surface ? { surface } : undefined,
        });
        void this.compactTranscriptIfNeeded().catch(e =>
            console.warn('[SessionTracker] compactTranscript error (non-fatal):', e)
        );
        this.scheduleLiveStateRefresh(true);

        // Keep history bounded (last 10 responses)
        if (this.assistantResponseHistory.length > 10) {
            this.assistantResponseHistory = this.assistantResponseHistory.slice(-10);
        }

        console.log(`[SessionTracker] lastAssistantMessage updated, history size: ${this.assistantResponseHistory.length}`);
        this.evictOldEntries();
        return true;
    }

    /**
     * Handle incoming transcript from native audio service
     */
    handleTranscript(segment: TranscriptSegment): { role: 'interviewer' | 'user' | 'assistant' } | null {
        // Track interim segments for interviewer to prevent data loss on stop
        if (segment.speaker === 'user') {
            if (isVerboseLogging() && (Math.random() < 0.05 || segment.final)) {
                console.log(`[SessionTracker] RX User Segment`, { final: segment.final, length: segment.text.length });
            }
        }
        if (segment.speaker === 'interviewer') {
            if (isVerboseLogging() && (Math.random() < 0.05 || segment.final)) {
                console.log(`[SessionTracker] RX Interviewer Segment`, { final: segment.final, length: segment.text.length });
            }

            if (!segment.final) {
                this.lastInterimInterviewer = segment;
            } else {
                this.lastInterimInterviewer = null;

                // Add segment to rolling buffer and evict old entries
                this.recentInterviewerBuffer.push({ text: segment.text, timestamp: segment.timestamp });
                const bufferCutoff = Date.now() - SessionTracker.INTERVIEWER_BUFFER_WINDOW_MS;
                this.recentInterviewerBuffer = this.recentInterviewerBuffer.filter(e => e.timestamp >= bufferCutoff);

                // Combine only adjacent coding-shaped fragments. A plain new
                // interview question is a topic boundary and must not inherit
                // signals from an earlier algorithm prompt.
                const currentSignalCount = this.codingQuestionSignalCount(segment.text);
                const priorFragments = this.recentInterviewerBuffer.slice(0, -1);
                const priorHasCodingSignal = priorFragments.some(e => this.codingQuestionSignalCount(e.text) > 0);
                const combinedText = this.recentInterviewerBuffer.map(e => e.text).join(' ');
                if (currentSignalCount >= 2) {
                    this.setCodingQuestion(priorHasCodingSignal && this.looksLikeCodingQuestion(combinedText)
                        ? combinedText
                        : segment.text, 'transcript');
                } else if (currentSignalCount > 0 && priorHasCodingSignal && this.looksLikeCodingQuestion(combinedText)) {
                    this.setCodingQuestion(combinedText, 'transcript');
                } else if (currentSignalCount === 0) {
                    this.recentInterviewerBuffer = [];
                }
            }
        }

        return this.addTranscript(segment);
    }

    // ============================================
    // Context Accessors
    // ============================================

    /**
     * Get context items within the last N seconds
     */
    getContext(lastSeconds: number = 120): ContextItem[] {
        const cutoff = Date.now() - (lastSeconds * 1000);
        return this.contextItems.filter(item => item.timestamp >= cutoff);
    }

    /**
     * DURABLE context window (Intelligence OS, 2026-06-12). Unlike `getContext()`,
     * which reads `contextItems` — hard-evicted to `contextWindowDuration` (180s) on
     * EVERY final segment by `evictOldEntries()` — this reads `fullTranscript`, the
     * session's persisted store that survives the 180s eviction. It exists to make
     * genuinely long-range recall possible: a project named at minute 1 is still
     * present at minute 62.
     *
     * WHY THIS METHOD EXISTS: `IntelligenceEngine.LIVE_MEMORY_WINDOW_SECONDS = 7200`
     * fed `getContext(7200)` into the long-range follow-up memory and assumed a 2h
     * window. But `contextItems` can never hold more than ~180s, so that path
     * silently saw at most the last two minutes — the long-range entity it was built
     * to recall had already been evicted. Pointing it at the durable store fixes the
     * bug for the common case (a multi-minute session under the compaction threshold).
     *
     * BOUND: after a >1800-segment session `compactTranscriptIfNeeded` summarizes and
     * evicts the OLDEST 500 raw segments into an epoch summary, so this returns only
     * the raw segments STILL RESIDENT — a minute-1 entity in a *very* long session can
     * still age out of the raw store into a summary. That's a far higher bar than the
     * 180s `contextItems` eviction this fixes; for the full summary-prefixed view see
     * `getFullSessionContext()`.
     *
     * @param lastSeconds Window size in seconds (default 7200 = 2h). `Infinity`
     *   returns the entire resident transcript.
     */
    getDurableContext(lastSeconds: number = 7200): ContextItem[] {
        const cutoff = Number.isFinite(lastSeconds)
            ? Date.now() - (lastSeconds * 1000)
            : -Infinity;
        const out: ContextItem[] = [];
        for (const seg of this.fullTranscript) {
            if (seg.timestamp < cutoff) continue;
            const text = (seg.text || '').trim();
            if (!text) continue;
            out.push({ role: this.mapSpeakerToRole(seg.speaker), text, timestamp: seg.timestamp, origin: seg.origin });
        }
        return out;
    }

    /**
     * The last assistant message. With NO argument, returns the shared,
     * cross-surface value (unchanged legacy behavior — meeting/WTA continuity
     * that intentionally wants "the last thing said on ANY surface" keeps
     * working exactly as before).
     *
     * With a `surface` argument (Phase 9 surface isolation, 2026-07-14),
     * returns ONLY that surface's own last message — `null` if that surface
     * has never written one, even if a DIFFERENT surface has. Use this for a
     * follow-up-referent resolution that must not treat a WTA/meeting answer
     * as the user's own prior manual-chat turn (the reported "concatenated/
     * unrelated WTA responses leaking into manual chat" defect).
     */
    getLastAssistantMessage(surface?: ConversationSurface): string | null {
        if (surface) {
            return this.lastAssistantMessageBySurface[surface] ?? null;
        }
        return this.lastAssistantMessage;
    }

    getAssistantResponseHistory(surface?: ConversationSurface): AssistantResponse[] {
        if (surface) {
            return this.assistantResponseHistory.filter((r) => r.surface === surface);
        }
        return this.assistantResponseHistory;
    }

    getLastInterimInterviewer(): TranscriptSegment | null {
        return this.lastInterimInterviewer;
    }

    /**
     * Context items for LLM prompts, including the latest interim interviewer
     * partial when finals have not caught up yet (matches What to Answer path).
     */
    getContextWithInterim(lastSeconds: number = 120): ContextItem[] {
        const contextItems = [...this.getContext(lastSeconds)];

        // RC-1 (session C, 2026-08-21): same resolver as the WTA injection site
        // in IntelligenceEngine — a cumulative provider interim (measured up to
        // 10K chars) must never be appended whole; only its novel tail is.
        const lastInterim = this.lastInterimInterviewer;
        if (lastInterim && lastInterim.text.trim().length > 0) {
            const { resolveInterimInjection } = require('./llm/interimInjectionGuard') as typeof import('./llm/interimInjectionGuard');
            const verdict = resolveInterimInjection({
                interim: { text: lastInterim.text, timestamp: lastInterim.timestamp },
                recentInterviewerFinals: contextItems.filter(item => item.role === 'interviewer'),
                lastContextItem: contextItems[contextItems.length - 1] ?? null,
                now: Date.now(),
            });
            if (verdict.action === 'inject') {
                contextItems.push({
                    role: 'interviewer',
                    text: verdict.text,
                    timestamp: lastInterim.timestamp,
                });
            }
        }

        return contextItems;
    }

    /**
     * Get formatted context string for LLM prompts
     */
    getFormattedContext(lastSeconds: number = 120): string {
        return this.formatContextItems(this.getContext(lastSeconds));
    }

    /**
     * Formatted context including rolling interim interviewer speech.
     */
    getFormattedContextWithInterim(lastSeconds: number = 120): string {
        return this.formatContextItems(this.getContextWithInterim(lastSeconds));
    }

    /** Timestamped, recency-aware session context shared by every live surface. */
    getLiveMomentContext(options: { sinceMs?: number; maxEvents?: number; maxChars?: number } = {}): string {
        return this.liveTimeline.formatForModel(options);
    }

    /**
     * Layered current-session memory for answer generation: compact semantic
     * state, older epoch summaries, and recent timestamped raw events. It is
     * explicitly scoped so callers cannot accidentally imply past-meeting recall.
     */
    getLiveAnswerContext(options: { sinceMs?: number; maxEvents?: number; maxChars?: number } = {}): string {
        const currentSessionId = this.currentMeetingMetadata?.id ?? 'unscoped-live-session';
        const epoch = this.transcriptEpochSummaries.length
            ? `<earlier_session_summaries>\n${this.transcriptEpochSummaries.join('\n---\n')}\n</earlier_session_summaries>\n`
            : '';
        const live = this.liveTimeline.formatForModel({
            sinceMs: options.sinceMs,
            maxEvents: options.maxEvents ?? 260,
            maxChars: options.maxChars ?? 20_000,
        });
        return `<answer_retrieval_scope current_session_id="${currentSessionId}" allow_past_meetings="false">\n${epoch}${live}\n</answer_retrieval_scope>`;
    }

    /** The same session as plain speech, for an answer the user will say out loud. */
    getSpokenConversation(): string {
        return [...this.transcriptEpochSummaries.map(summary => `Earlier: ${summary}`), this.liveTimeline.formatConversation()]
            .filter(Boolean).join('\n');
    }

    recordLiveScreen(text: string, metadata?: Record<string, string | number | boolean>): void {
        this.liveTimeline.append({ kind: 'screen', actor: 'system', text, metadata });
        void this.compactTranscriptIfNeeded().catch(e =>
            console.warn('[SessionTracker] compactTranscript error (non-fatal):', e)
        );
        this.scheduleLiveStateRefresh(false);
    }

    recordLiveUserAction(text: string, metadata?: Record<string, string | number | boolean>): void {
        this.liveTimeline.append({ kind: 'user_action', actor: 'candidate', text, metadata });
    }

    recordLiveSourceOutcome(text: string, metadata?: Record<string, string | number | boolean>): void {
        this.liveTimeline.append({ kind: 'source_retrieval', actor: 'system', text, metadata });
    }

    updateLiveSessionState(patch: LiveSessionStatePatch): void {
        this.liveTimeline.applyStatePatch(patch);
    }

    recordLiveLatency(metric: string, durationMs: number): void {
        this.liveTimeline.recordLatency(metric, durationMs);
    }

    getLiveLatency(metric: string): LiveLatencySnapshot {
        return this.liveTimeline.getLatency(metric);
    }

    private formatContextItems(items: ContextItem[]): string {
        return items.map(item => {
            const label = item.origin === 'manual_chat' ? 'TYPED REQUEST (NOT SPOKEN)' : item.role === 'interviewer' ? 'INTERVIEWER' :
                item.role === 'user' ? 'ME' :
                    'ASSISTANT (PREVIOUS SUGGESTION)';
            return `[${label}]: ${item.text}`;
        }).join('\n');
    }

    /**
     * Get the last interviewer turn
     */
    getLastInterviewerTurn(): string | null {
        for (let i = this.contextItems.length - 1; i >= 0; i--) {
            if (this.contextItems[i].role === 'interviewer') {
                return this.contextItems[i].text;
            }
        }
        return null;
    }

    /** Latest finalized candidate speech, retained as context rather than a trigger. */
    getLastCandidateTurn(): string | null {
        for (let i = this.transcriptArchive.length - 1; i >= 0; i--) {
            const segment = this.transcriptArchive[i];
            if (this.mapSpeakerToRole(segment.speaker) === 'user'
                && (segment.origin === 'stt' || segment.origin === undefined)) {
                return segment.text;
            }
        }
        return null;
    }

    /**
     * Get full session context from accumulated transcript (User + Interviewer + Assistant)
     */
    getFullSessionContext(): string {
        const recentTranscript = this.fullTranscript.map(segment => {
            const role = this.mapSpeakerToRole(segment.speaker);
            const label = segment.origin === 'manual_chat' ? 'TYPED REQUEST (NOT SPOKEN)' : role === 'interviewer' ? 'INTERVIEWER' :
                role === 'user' ? 'ME' :
                    'ASSISTANT';
            return `[${label}]: ${segment.text}`;
        }).join('\n');

        // Prepend epoch summaries for full session context preservation
        if (this.transcriptEpochSummaries.length > 0) {
            const epochContext = this.transcriptEpochSummaries.join('\n---\n');
            return `[SESSION HISTORY - EARLIER DISCUSSION]\n${epochContext}\n\n[RECENT TRANSCRIPT]\n${recentTranscript}`;
        }

        return recentTranscript;
    }

    // ============================================
    // Session Data Accessors (for MeetingPersistence)
    // ============================================

    getFullTranscript(): TranscriptSegment[] {
        return this.transcriptArchive;
    }

    getFullUsage(): any[] {
        return this.fullUsage;
    }

    getRecentManualTurn(maxAgeMs: number = 5 * 60 * 1000): { question: string; answer: string; timestamp: number } | null {
        // Usage entries are appended chronologically by current callers; if a future
        // restore/replay path pushes out-of-order entries, sort by timestamp here.
        const cutoff = Date.now() - maxAgeMs;
        for (let i = this.fullUsage.length - 1; i >= 0; i--) {
            const entry = this.fullUsage[i];
            if (!entry || entry.timestamp < cutoff) continue;
            if (entry.type !== 'chat') continue;
            if (entry.source !== 'manual_chat') continue;
            if (entry.synthetic === true) continue;

            const question = typeof entry.question === 'string' ? entry.question.trim() : '';
            const answer = typeof entry.answer === 'string' ? entry.answer.trim() : '';
            if (!question || !answer) continue;
            if (question === 'Clarify Question' || question === 'Recap Meeting') continue;

            return { question, answer, timestamp: entry.timestamp };
        }
        return null;
    }

    getSessionStartTime(): number {
        return this.sessionStartTime;
    }

    // ============================================
    // Usage Tracking
    // ============================================

    /**
     * Cap usage array with simple eviction (usage doesn't need summarization)
     */
    capUsageArray(): void {
        if (this.fullUsage.length > 500) {
            this.fullUsage = this.fullUsage.slice(-500);
        }
    }

    /**
     * Public method to log usage from external sources (e.g. IPC direct chat)
     */
    logUsage(type: string, question: string, answer: string): void {
        this.fullUsage.push({
            type,
            timestamp: Date.now(),
            question,
            answer,
            source: type === 'chat' ? 'manual_chat' : 'external',
        });
        this.capUsageArray();
    }

    pushUsage(entry: any): void {
        this.fullUsage.push(entry);
        this.capUsageArray();
    }

    // ============================================
    // Interim Transcript Flush
    // ============================================

    /**
     * Force-save any pending interim transcript (called on meeting stop)
     */
    flushInterimTranscript(): void {
        if (this.lastInterimInterviewer) {
            console.log('[SessionTracker] Force-saving pending interim transcript', { length: this.lastInterimInterviewer.text.length });
            const finalSegment = { ...this.lastInterimInterviewer, final: true };
            this.addTranscript(finalSegment);
            this.lastInterimInterviewer = null;
        }
    }

    // ============================================
    // Reset
    // ============================================

    reset(): void {
        this.liveStateGeneration++;
        this.liveStateRefreshController?.abort('session_reset');
        this.liveStateRefreshController = null;
        this.liveStateRefreshInFlight = false;
        if (this.liveStateRefreshTimer) clearTimeout(this.liveStateRefreshTimer);
        this.liveStateRefreshTimer = null;
        this.liveStateDirty = false;
        this.finalTurnsSinceLiveStateRefresh = 0;
        this.liveStateRefreshFailures = 0;
        this.contextItems = [];
        this.fullTranscript = [];
        this.transcriptArchive = [];
        this.fullUsage = [];
        this.transcriptEpochSummaries = [];
        this.compactionController?.abort('session_reset');
        this.compactionController = null;
        this.isCompacting = false;
        this.nextCompactionAt = 0;
        this.sessionStartTime = Date.now();
        this.lastAssistantMessage = null;
        this.lastAssistantMessageBySurface = {};
        this.lastCommittedAttemptBySurface = {};
        this.assistantResponseHistory = [];
        this.lastInterimInterviewer = null;
        this.detectedCodingQuestion = null;
        this.codingQuestionSource = null;
        this.codingQuestionSetAt = null;
        this.recentInterviewerBuffer = [];
        this.currentMeetingMetadata = null;
        this.liveTimeline.reset();
    }

    // ============================================
    // Private Helpers
    // ============================================

    mapSpeakerToRole(speaker: string): 'interviewer' | 'user' | 'assistant' {
        if (speaker === 'user') return 'user';
        if (speaker === 'assistant') return 'assistant';
        return 'interviewer'; // system audio = interviewer
    }

    private evictOldEntries(): void {
        const cutoff = Date.now() - (this.contextWindowDuration * 1000);
        this.contextItems = this.contextItems.filter(item => item.timestamp >= cutoff);

        // Safety limit
        if (this.contextItems.length > this.maxContextItems) {
            this.contextItems = this.contextItems.slice(-this.maxContextItems);
        }
    }

    /**
     * Compact both live events and transcript history into one rolling summary.
     * Commit only after success; failures retain raw evidence and back off.
     */
    private async compactTranscriptIfNeeded(): Promise<void> {
        if (this.isCompacting || !this.recapLLM || Date.now() < this.nextCompactionAt) return;
        const batch = this.liveTimeline.getHistoryCompactionBatch();
        const oldEntries: TranscriptSegment[] = [];
        if (this.fullTranscript.length > 1800) {
            let chars = 0;
            for (const segment of this.fullTranscript.slice(0, 500)) {
                const size = JSON.stringify(segment).length;
                if (chars + size > 24_000) break;
                oldEntries.push(segment);
                chars += size;
            }
        }
        if (!batch.length && !oldEntries.length) return;
        const generation = this.liveStateGeneration;
        const recap = this.recapLLM;
        const controller = new AbortController();
        this.compactionController = controller;
        const deadline = setTimeout(() => controller.abort('history_compaction_timeout'), 30_000);
        deadline.unref?.();
        this.isCompacting = true;
        try {
            const summaryInput = JSON.stringify({
                previousSummary: this.transcriptEpochSummaries.join('\n'),
                events: batch.map(event => ({
                    at: new Date(event.occurredAt).toISOString(), actor: event.actor,
                    kind: event.kind, text: event.text, metadata: event.metadata,
                })),
                transcript: oldEntries.map(seg => ({
                    at: new Date(seg.timestamp).toISOString(), actor: this.mapSpeakerToRole(seg.speaker),
                    origin: seg.origin, text: seg.text,
                })),
            });
            const summary = await awaitWithAbort(recap.generate(
                'Maintain earlier CURRENT-session memory by merging the previous summary with these older events. '
                + 'Preserve concrete constraints, personal facts, code behavior, design decisions and open questions, '
                + 'with timestamps and speaker identity where relevant. Keep still-valid earlier facts; prefer corrections '
                + 'over superseded statements. Assistant suggestions and typed manual_chat requests are not spoken candidate claims. '
                + 'Return a compact factual summary, not an answer to the interviewer.\n\n' + summaryInput,
                { requireCompleteInput: true, signal: controller.signal },
            ), controller.signal);
            if (generation !== this.liveStateGeneration) return;
            if (!summary?.trim()) {
                this.nextCompactionAt = Date.now() + 30_000;
                return;
            }
            this.transcriptEpochSummaries = [summary.trim()];
            this.liveTimeline.commitHistoryCompaction(batch);
            if (oldEntries.length) this.fullTranscript = this.fullTranscript.slice(oldEntries.length);
            console.log('[SessionTracker] Session history compacted', { events: batch.length, transcript: oldEntries.length });
        } catch (error) {
            if (generation === this.liveStateGeneration) this.nextCompactionAt = Date.now() + 30_000;
            console.warn('[SessionTracker] History compaction failed; raw evidence retained:', (error as Error)?.message ?? error);
        } finally {
            clearTimeout(deadline);
            if (this.compactionController === controller) {
                this.compactionController = null;
                this.isCompacting = false;
            }
        }
    }
}
