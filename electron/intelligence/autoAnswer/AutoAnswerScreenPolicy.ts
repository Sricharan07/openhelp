const EXPLICIT_SCREEN_REFERENCE = /\b(?:on|from|off)\s+(?:my|the|your|this)\s+screen\b|\bscreen\s+(?:shows?|says?|displaying|visible)\b/i;
const VISUAL_REQUEST = /\b(?:what (?:do|can) you see|can you (?:see|read)|look at|shown here|displayed here|visible here)\b/i;
const DEICTIC_VISUAL = /\b(?:this|that|the)\s+(?:screenshot|image|diagram|chart|graph|slide|error message|stack trace|code|code snippet|window|page)\b/i;
const WHITEBOARD_REQUEST = /\bwhiteboard\b|\b(?:draw|sketch|diagram)\s+(?:an?|the|this)\s+(?:system|architecture|design|flow|solution|diagram)\b/i;
const DEICTIC_WORK = /\b(?:this|that|the)\s+(?:coding\s+)?(?:problem|task|challenge)\b/i;
const SCREEN_WORKFLOW_FOLLOWUP = /\b(?:write|show|give|provide|complete|finish|implement|explain|review|fix|debug)\b.{0,80}\b(?:code|function|solution|approach|complexity|python|java|typescript)\b|\b(?:go ahead|proceed|continue)\b.{0,80}\b(?:solve|write|implement|build|debug|fix|solution|design|architecture|code|implementation|complexity)\b/i;
const TECHNICAL_SCENARIO_CONTINUATION = /^(?:(?:good|okay|ok|right|great)[,.:;!]?\s+)?(?:now[,.:;!]?\s+)?(?:imagine|assume|suppose|consider|what if)\b.{0,180}\b(?:event|request|traffic|worker|service|database|cache|queue|region|instance|server|node|timestamp|order|latency|availability|throughput|duplicate|failure|crash|scale|permission|tenant)s?\b/i;
const CONTEXT_DEPENDENT_FOLLOWUP = /^\s*(?:assume|yes|no|okay|right|correct|sure)\b|\b(?:go ahead|proceed|continue)\b/i;
const INTERNAL_IMPLEMENTATION_REQUEST = /\b(?:internal|private|proprietary|confidential|non-?public)\b.{0,80}\b(?:implementation|internals?|details?)\b|\b(?:implementation|internals?|details?)\b.{0,80}\b(?:internal|private|proprietary|confidential|non-?public)\b/i;

/** Capture for explicit visual asks and technical continuations tied to the visible task. */
export function shouldCaptureScreenForAutomaticAnswer(question: string): boolean {
    const text = question.trim();
    if (!text) return false;
    return EXPLICIT_SCREEN_REFERENCE.test(text)
        || VISUAL_REQUEST.test(text)
        || DEICTIC_VISUAL.test(text)
        || WHITEBOARD_REQUEST.test(text)
        || DEICTIC_WORK.test(text)
        || SCREEN_WORKFLOW_FOLLOWUP.test(text)
        || TECHNICAL_SCENARIO_CONTINUATION.test(text);
}

/**
 * Partial follow-ups and screen-deictic requests are unsafe to speculate on:
 * their missing suffix or pixels often contain the actual task. Wait for the
 * finalized turn, while the main process captures the screen in parallel.
 */
export function shouldDeferContextDependentSpeculation(question: string): boolean {
    const text = question.trim();
    if (!text) return false;
    return shouldCaptureScreenForAutomaticAnswer(text)
        || CONTEXT_DEPENDENT_FOLLOWUP.test(text)
        // The unfinished suffix often changes this from a normal technical
        // question into a non-public-information boundary. Waiting avoids an
        // irrelevant attachment lookup from an incomplete vendor name.
        || INTERNAL_IMPLEMENTATION_REQUEST.test(text);
}
