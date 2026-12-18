/**
 * Interviewer-channel precondition for an automatic dispatch (V3 Amendment 1).
 *
 * Consumes the interviewer channel's transitions from the native tracker
 * (native-module/src/channel_state.rs via SystemAudioCapture 'speech_edge') and
 * answers one question at the moment every other guard has passed: may we
 * dispatch NOW, or must we HOLD because the interviewer is still talking?
 *
 * The candidate's own speech is not an input. In an interview they start
 * answering a second or two after the question, while they read the
 * suggestion, which is exactly when it is needed.
 *
 * Pure apart from the injected clock; the controller owns the timers.
 */

import type { SpeechEdge } from '../../audio/speechEdge';

/** While the interviewer is still talking, re-check on this cadence. Unfitted placeholder. */
export const INTERVIEWER_RECHECK_MS = 400;

export type ChannelVerdict =
    | { kind: 'dispatch' }
    | { kind: 'hold'; holdMs: number };

export class AutoAnswerChannelGate {
    private interviewerSpeaking = false;
    private lastInterviewerEndedAt: number | null = null;

    isInterviewerSpeaking(): boolean { return this.interviewerSpeaking; }
    /** Epoch ms of the interviewer channel's last speech→silence edge, or null. */
    getLastInterviewerEndedAt(): number | null { return this.lastInterviewerEndedAt; }

    /** Record an interviewer-channel transition. */
    noteEdge(edge: SpeechEdge): void {
        if (edge.channel !== 'interviewer') return;
        this.interviewerSpeaking = edge.speaking;
        if (!edge.speaking) this.lastInterviewerEndedAt = edge.atMs;
    }

    /** Drop derived timestamps on meeting stop; the live flag is re-reported by the tracker on the next start. */
    reset(): void {
        this.lastInterviewerEndedAt = null;
    }

    /**
     * Evaluate at the moment of dispatch. The interviewer resumed inside the
     * quiet window: the question may not be over, so re-check; the next final
     * restarts the quiet window properly. A question is never dropped here.
     * Live 2026-10-20: "…disagreed with your manager. How did you handle it?"
     * was dropped mid-question and never answered.
     */
    verdict(): ChannelVerdict {
        return this.interviewerSpeaking ? { kind: 'hold', holdMs: INTERVIEWER_RECHECK_MS } : { kind: 'dispatch' };
    }
}
