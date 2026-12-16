// electron/llm/speculativeSimilarity.ts
//
// Reuse gate for the speculative pre-fetch: when the finished interviewer
// question arrives, decide whether the answer generated from the speculative
// partial can be served, or the generation must restart. Extracted from
// IntelligenceEngine.jaccardSimilarity (PR #427 tech-debt finding, 2026-08-05)
// so the gate is unit-testable and the antonym guard below has a home.

function wordsOf(text: string): Set<string> {
    return new Set(text.toLowerCase().match(/\b\w+\b/g) ?? []);
}

// Blend of Jaccard and containment. Pure Jaccard underestimates similarity
// when the final transcript adds only punctuation or conversational filler, so
// the raw score rewards containment. The semantic guards below prevent that
// reward from accepting a partial that is still missing answer-bearing words.
function blendedTokenSimilarity(setA: Set<string>, setB: Set<string>): number {
    if (setA.size === 0 && setB.size === 0) return 1;
    let intersection = 0;
    setA.forEach(w => { if (setB.has(w)) intersection++; });
    const jaccard = intersection / (setA.size + setB.size - intersection);
    const containment = setA.size > 0 ? intersection / setA.size : 0;
    return Math.max(jaccard, containment * 0.9);
}

// Function words plus the generic interview scaffolding ("tell me about a…")
// that appears in nearly every question. These words inflate raw token overlap
// between OPPOSITE questions: "Tell me about a time you succeeded" vs
// "…you failed" shares 6 of its 7 tokens and scored 0.771 — above the 0.75
// reuse threshold — despite needing a completely different answer.
const STOP_WORDS = new Set([
    'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am',
    'do', 'does', 'did', 'have', 'has', 'had', 'having',
    'what', 'which', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how',
    'can', 'could', 'would', 'should', 'will', 'shall', 'may', 'might', 'must',
    'i', 'me', 'my', 'mine', 'we', 'us', 'our', 'ours',
    'you', 'your', 'yours', 'he', 'him', 'his', 'she', 'her', 'hers',
    'it', 'its', 'they', 'them', 'their', 'theirs',
    'and', 'or', 'but', 'not', 'no', 'so', 'if', 'then', 'than',
    'that', 'this', 'these', 'those', 'there', 'here',
    'of', 'in', 'on', 'at', 'to', 'for', 'with', 'from', 'by', 'as',
    'some', 'any', 'about', 'please', 'tell', 'give', 'let', 'lets',
]);

function contentWordsOf(text: string): Set<string> {
    const content = new Set<string>();
    wordsOf(text).forEach(w => { if (!STOP_WORDS.has(w)) content.add(w); });
    return content;
}

// Below this blended-similarity level on content words alone, the questions'
// meaning-carrying vocabulary disagrees and a high raw score is stop-word
// inflation. Calibration points: antonym pairs (succeeded/failed,
// strengths/weaknesses) land at 0.45; true prefix completions land at 0.9.
const CONTENT_AGREEMENT_MIN = 0.6;

// Hard cap applied when a content word was SUBSTITUTED between the partial and
// the final (best→worst, succeeded→failed, Java→JavaScript). Safely below the
// 0.75 reuse threshold so a substitution can never reuse a prepared answer.
const CONTENT_SUBSTITUTION_CAP = 0.6;

// A final-only content word means the completed question added information the
// speculative generation never saw. This includes the common STT shape that
// caused a live false accept: "Can you walk me through how you designed" was
// reused for "...Oz, and explain why you chose hybrid retrieval?". Keep the
// cap above PlannerDecision's 0.5 same-utterance threshold but below the 0.75
// answer-reuse threshold: it remains one utterance for cooldown purposes while
// forcing the answer to regenerate from the complete question.
const CONTENT_EXPANSION_CAP = 0.6;

export function speculativeQuestionSimilarity(speculative: string, final: string): number {
    const raw = blendedTokenSimilarity(wordsOf(speculative), wordsOf(final));
    const contentA = contentWordsOf(speculative);
    const contentB = contentWordsOf(final);
    // An all-scaffold partial ("Can you tell me about") carries no answerable
    // meaning. It must not inherit the high raw containment score once the
    // final transcript supplies the subject.
    if (contentA.size === 0 || contentB.size === 0) {
        return contentA.size === contentB.size ? raw : Math.min(raw, CONTENT_EXPANSION_CAP);
    }
    const content = blendedTokenSimilarity(contentA, contentB);

    // SUBSTITUTION, NOT COMPLETION (100-pair sweep, 2026-08-11): the set-
    // similarity guard below dilutes in longer questions — "made your best
    // decision" vs "made your worst decision" shares 4 of 5 content words, so
    // content agreement clears the floor and the raw blend (0.800) false-
    // accepts, even though the single flipped word flips the entire answer.
    //
    // A prefix COMPLETION never has this shape: the partial's content words are
    // a subset of the final's (words are only APPENDED). When BOTH sides hold a
    // meaningful word the other lacks, a word was REPLACED — the final asks
    // about something the speculation never contained. Cost asymmetry decides
    // the response: a false reject re-generates (latency), a false accept
    // speaks the wrong answer aloud. Cap below the threshold, always.
    //
    // Tokens under 3 chars are ignored here: contractions tokenize into
    // fragments ("what's" → "what","s"; "can't" → "can","t") that would
    // otherwise register as phantom substitutions on ordinary rephrasing.
    const meaningful = (w: string) => w.length >= 3;
    let partialHasExclusive = false;
    contentA.forEach(w => { if (meaningful(w) && !contentB.has(w)) partialHasExclusive = true; });
    let finalHasExclusive = false;
    contentB.forEach(w => { if (meaningful(w) && !contentA.has(w)) finalHasExclusive = true; });
    if (partialHasExclusive && finalHasExclusive) {
        return Math.min(raw, content, CONTENT_SUBSTITUTION_CAP);
    }

    // APPENDED CONSTRAINT OR SUBJECT. A prefix completion is safe to reuse only
    // when it adds stop words/punctuation, not new meaning-bearing vocabulary.
    // False reject costs one fresh generation; false accept shows the user an
    // answer to a question the interviewer did not finish asking yet.
    if (finalHasExclusive) {
        return Math.min(raw, content, CONTENT_EXPANSION_CAP);
    }

    // Content disagreement caps the score below the reuse threshold: stop-word
    // overlap alone must never serve a prepared answer to a different question.
    return content < CONTENT_AGREEMENT_MIN ? Math.min(raw, content) : raw;
}
