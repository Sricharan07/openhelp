// Local compatibility ledger. Upstream reviews and identity reporting are disabled.
import { app } from "electron"
import fs from "fs"
import path from "path"

const REVIEW_STATE_FILE = "review-state.json"

// Pure eligibility logic is in ReviewPromptLogic.ts (testable without Electron),
// which also OWNS the thresholds. This file previously redeclared all four as
// private copies; three were never read, and the fourth silently duplicated the
// redisplay delay used to stamp next_eligible_at. Import instead, so a change
// to the policy cannot leave this file writing cooldowns on the old schedule.
import { shouldShowPromptLocal, REVIEW_PROMPT_CONSTANTS } from "./ReviewPromptLogic"
export { shouldShowPromptLocal }

const { PROMPT_REDISPLAY_DELAY_MS } = REVIEW_PROMPT_CONSTANTS

export interface ReviewPromptLocalState {
    has_reviewed: boolean
    dismissed_count: number
    dont_show_again: boolean
    last_prompted_at: string | null
    last_dismissed_at: string | null
    next_eligible_at: string | null
    session_count: number
    total_usage_ms: number
}

export interface ReviewSessionEndResult {
    session_count: number
    total_usage_ms: number
    usage_ms: number
    counted: boolean
}

const DEFAULT_STATE: ReviewPromptLocalState = {
    has_reviewed: false,
    dismissed_count: 0,
    dont_show_again: false,
    last_prompted_at: null,
    last_dismissed_at: null,
    next_eligible_at: null,
    session_count: 0,
    total_usage_ms: 0,
}

export class ReviewService {
    private static instance: ReviewService | null = null
    private state: ReviewPromptLocalState = { ...DEFAULT_STATE }
    private statePath: string
    private writeTimer: NodeJS.Timeout | null = null
    private sessionStartTime: number | null = null

    private constructor() {
        this.statePath = path.join(app.getPath("userData"), REVIEW_STATE_FILE)
        this.loadFromDisk()
    }

    static getInstance(): ReviewService {
        if (!ReviewService.instance) ReviewService.instance = new ReviewService()
        return ReviewService.instance
    }

    // ── persistence ───────────────────────────────────────────────────────

    private loadFromDisk() {
        try {
            if (fs.existsSync(this.statePath)) {
                const raw = fs.readFileSync(this.statePath, "utf8")
                const parsed = JSON.parse(raw)
                if (parsed && typeof parsed === "object") {
                    this.state = { ...DEFAULT_STATE, ...parsed }
                }
            }
        } catch (err) {
            // Corrupt state file → reset to defaults; do NOT crash the app over
            // a review-prompt ledger.
            console.warn("[ReviewService] Could not load review-state.json:", (err as Error)?.message)
            this.state = { ...DEFAULT_STATE }
        }
    }

    private scheduleWrite() {
        if (this.writeTimer) return
        this.writeTimer = setTimeout(() => {
            this.writeTimer = null
            this.commitNow()
        }, 250)
    }

    /** Single-sourced atomic write. Used by both the debounced scheduleWrite
     *  tail AND by flush() / beforeQuit() to defeat the 250ms debounce window. */
    private commitNow() {
        try {
            const tmp = this.statePath + ".tmp"
            fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8")
            fs.renameSync(tmp, this.statePath)
        } catch (err) {
            console.warn("[ReviewService] Could not persist review-state.json:", (err as Error)?.message)
        }
    }

    // ── session + usage tracking ──────────────────────────────────────────

    /** Call when a meaningful user session starts (app open / overlay start). */
    recordSessionStart() {
        // Idempotent: a renderer reload or accidental duplicate IPC should not
        // shorten the active session by resetting the start timestamp.
        if (this.sessionStartTime == null) this.sessionStartTime = Date.now()
    }

    /** Call when the session ends. Adds elapsed ms to total_usage_ms and
     *  bumps session_count by 1. Returns the new totals so callers can sync
     *  to the backend if they wish. No-op (returns current totals) when
     *  recordSessionStart was never called or elapsed is 0 — prevents the
     *  double-call / no-call-starts case from bumping session_count and
     *  flooding the backend with zero-usage reports. */
    recordSessionEnd(): ReviewSessionEndResult {
        const now = Date.now()
        if (this.sessionStartTime == null) {
            return {
                session_count: this.state.session_count,
                total_usage_ms: this.state.total_usage_ms,
                usage_ms: 0,
                counted: false,
            }
        }
        const elapsed = Math.max(0, Math.min(now - this.sessionStartTime, 6 * 60 * 60 * 1000))
        this.state.total_usage_ms += elapsed
        this.state.session_count += 1
        this.sessionStartTime = null
        this.scheduleWrite()
        return {
            session_count: this.state.session_count,
            total_usage_ms: this.state.total_usage_ms,
            usage_ms: elapsed,
            counted: true,
        }
    }

    /** Force-flush any pending writes. Call on app quit. */
    flush() {
        if (this.writeTimer) {
            clearTimeout(this.writeTimer)
            this.writeTimer = null
        }
        this.commitNow()
    }

    /** App-quit convenience: closes the current session and flushes state.
     *  Idempotent — safe to call alongside flush() or in addition to the
     *  beforeunload-renderer path. */
    beforeQuit(): ReviewSessionEndResult {
        const result = this.recordSessionEnd()
        this.flush()
        return result
    }

    // ── prompt gating (local decision, used as a UX pre-check before the
    //    network round trip; the backend is authoritative). ───────────────

    shouldShowPrompt(): { eligible: boolean; reason: string } {
        return { eligible: false, reason: "upstream_reviews_disabled" };
    }

    markShown() {
        this.state.last_prompted_at = new Date().toISOString()
        this.scheduleWrite()
    }

    markDismissLater() {
        // CRITICAL FIX (audit HIGH #4): bump last_dismissed_at (separately from
        // last_prompted_at) so the 7-day redisplay window is anchored to the
        // last dismissal, not the last prompt-display.
        const now = new Date().toISOString()
        this.state.dismissed_count += 1
        this.state.last_dismissed_at = now
        this.state.next_eligible_at = new Date(Date.now() + PROMPT_REDISPLAY_DELAY_MS).toISOString()
        this.scheduleWrite()
    }

    markDontShowAgain() {
        const now = new Date().toISOString()
        this.state.dismissed_count += 1
        this.state.dont_show_again = true
        this.state.last_dismissed_at = now
        this.state.next_eligible_at = null
        this.scheduleWrite()
    }

    markReviewed(reviewId: string) {
        this.state.has_reviewed = true
        this.state.dont_show_again = true
        this.state.last_prompted_at = new Date().toISOString()
        this.state.next_eligible_at = null
        this.scheduleWrite()
    }

    /** Local state snapshot for the renderer. The renderer may choose to
     *  cross-check with the backend endpoint for cross-install dedupe. */
    getLocalState(): ReviewPromptLocalState {
        return { ...this.state }
    }

    /** Sync the local ledger with the server's view of the world. Useful
     *  on app launch so a "Don't show again" from another install sticks. */
    async syncWithBackend(apiKey: string | null, hardwareId: string | null): Promise<void> {
        // Upstream review syncing is disabled in this community build.
    }

    /** Fire-and-forget usage sync after a session ends. */
    async reportUsage(apiKey: string | null, hardwareId: string | null, usageMs: number): Promise<void> {
        // Session usage stays on this device.
    }

    async reportEvent(apiKey: string | null, hardwareId: string | null, event: Record<string, unknown>): Promise<void> {
        // Review events are not sent to an upstream server.
    }

    // ── API call helpers used by the modal ─────────────────────────────────

    async submitReview(apiKey: string | null, hardwareId: string | null, payload: {
        rating: number
        review_text: string | null
        app_version: string
        platform: string
        build_channel: string
        email: string | null
    }): Promise<{ ok: boolean; id?: string; error?: string; status?: number }> {
        return { ok: false, error: "upstream_reviews_disabled" };
    }

    async updateTestimonial(apiKey: string | null, hardwareId: string | null, reviewId: string, payload: {
        name: string | null
        role: string | null
        company: string | null
        can_use_publicly: boolean
        display_name_publicly: boolean
    }): Promise<{ ok: boolean; error?: string; status?: number }> {
        return { ok: false, error: "upstream_reviews_disabled" };
    }

    async getPromptState(apiKey: string | null, hardwareId: string | null): Promise<{ ok: boolean; state?: ReviewPromptLocalState; eligible?: boolean; reason?: string }> {
        return { ok: true, state: this.getLocalState(), eligible: false, reason: "upstream_reviews_disabled" };
    }
}

/** Get the app version (cached at module load). */
let _appVersion: string | null = null
export function getReviewAppVersion(): string {
    if (_appVersion != null) return _appVersion
    try {
        _appVersion = app.getVersion() || ""
    } catch {
        _appVersion = ""
    }
    return _appVersion || ""
}

/** Resolve the platform string the backend expects. */
export function getReviewPlatform(): "macos" | "windows" | "linux" | "other" {
    switch (process.platform) {
        case "darwin": return "macos"
        case "win32": return "windows"
        case "linux": return "linux"
        default: return "other"
    }
}

/** Hardware ID resolution — pulled lazily because the native module may
 *  load after this module (esm/cjs interop in the bundled electron). */
export async function getReviewHardwareId(): Promise<string | null> {
    return null;
    }

/** Get the openhelp API key for outbound calls (paid users). Free/trial
 *  users fall back to anonymous HWID-only submission. */
export function getReviewApiKey(): string | null {
    return null;
    }
