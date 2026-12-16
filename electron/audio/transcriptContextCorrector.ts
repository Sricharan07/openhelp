export interface TranscriptCorrectionContext {
    previousAssistantText?: string | null;
    referenceTexts?: string[];
    /** High-confidence names derived from the active mode and attachment filenames. */
    preferredTerms?: string[];
    /** Profile résumé employers and project names (extractOwnTranscriptTerms). */
    ownNames?: string[];
    /** Résumé employers: the only all-lowercase names repaired or capitalised. */
    ownEmployers?: string[];
    /** Profile résumé brand-cased technologies ('pgvector', 'PyTorch'). */
    ownTerms?: string[];
    /** Every résumé company, project token, skill and technology: never rewritten. */
    ownKnown?: string[];
    /** Résumé raw text: a word the user's own résumé contains is real. */
    ownTexts?: string[];
}

export type OwnTranscriptTerms = Required<Pick<TranscriptCorrectionContext, 'ownNames' | 'ownEmployers' | 'ownTerms' | 'ownKnown' | 'ownTexts'>>;

export interface TranscriptCorrectionResult {
    text: string;
    changed: boolean;
    replacement?: string;
    reason?: 'duplicate-utterance' | 'technical-status-code' | 'active-project-topic' | 'unique-short-project-name' | 'short-reference-name' | 'contextual-preferred-name' | 'own-term-near-miss';
}

const ACTION_NAME_RE = /\b(?:[Bb]uilt\s+and\s+operate|[Bb]uilt|[Dd]esigned|[Dd]eveloped|[Ss]hipped|[Rr]eleased|[Bb]uilding|[Cc]reated|[Oo]perate)\s+(?:(?:an?|the)\s+)?([A-Z][A-Za-z0-9.-]*(?:\s+[A-Z][A-Za-z0-9.-]*){0,2})/g;
const GENERIC_TERMS = new Set([
    'AI', 'ML', 'LLM', 'API', 'AWS', 'CI', 'MCP', 'RL', 'SaaS',
]);
const LABEL_STOP_WORDS = new Set([
    'ai', 'ml', 'resume', 'cv', 'interview', 'playbook', 'prep', 'preparation',
    'technical', 'behavioral', 'general', 'meeting', 'notes', 'document', 'file',
    'job', 'role', 'description', 'application', 'candidate', 'profile', 'mode',
]);

/** Lowercase-led, inner-capital or digit spellings STT will not produce on its own. */
const BRAND_CASED_RE = /^[a-z]|[a-z][A-Z]|\d/;

function cleanTerm(value: string): string {
    // A ')' closing a '(' is part of the term ('O(n)'), not punctuation.
    return value
        .replace(value.includes('(') ? /[.,;:!?([\]{}]+$/g : /[.,;:!?()[\]{}]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizedWord(value: string): string {
    return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function normalizedWords(value: string): string[] {
    return value.split(/\s+/).map(normalizedWord).filter(Boolean);
}

/** Repair punctuation/number formatting that changes a spoken HTTP status. */
function normalizeTechnicalStatusCode(text: string): string {
    let corrected = text.replace(/\bfive[\s-]+(?:oh|zero)[\s-]+three\b/gi, '503');
    corrected = corrected.replace(
        /(\b(?:http|status(?:\s+code)?|error(?:\s+code)?|returns?|returned|responds?\s+with)\b[^.!?\n]{0,40})\b5\s*\/\s*3\b/gi,
        (_match, prefix: string) => `${prefix}503`,
    );
    corrected = corrected.replace(/\b5\s*\/\s*3\b(?=\s+(?:status|errors?|responses?)\b)/gi, '503');
    return corrected;
}

/** Detect the same remote utterance leaking from laptop speakers into the mic. */
export function isLikelyCrossChannelEcho(
    userText: string,
    interviewerText: string,
    ageMs: number,
): boolean {
    // The two streaming sockets endpoint independently. Long utterances can
    // commit on the mic several seconds after the system channel even though
    // both heard the same laptop-speaker audio. Similarity remains the strong
    // guard, so a wider timing window does not suppress an ordinary reply.
    if (ageMs < 0 || ageMs > 8000) return false;
    const userWords = normalizedWords(userText);
    const interviewerWords = normalizedWords(interviewerText);
    if (userWords.length < 4 || interviewerWords.length < 4) return false;
    if (userWords.length === interviewerWords.length
        && userWords.every((word, index) => word === interviewerWords[index])) {
        return true;
    }

    // Acoustic echo is often committed differently by the two recognizers:
    // the mic channel can end early or turn the final word into an ellipsis.
    // The observed system/mic pair was the complete "...hybrid retrieval?"
    // versus a mic commit ending "...high...". Exact word-count equality
    // misses that duplicate and stores it as a candidate answer. Admit only
    // long, near-identical strings with comparable lengths; a genuine reply
    // that merely repeats part of the question remains well below this bar.
    const userNormalized = userWords.join(' ');
    const interviewerNormalized = interviewerWords.join(' ');
    const longerLength = Math.max(userNormalized.length, interviewerNormalized.length);
    const shorterLength = Math.min(userNormalized.length, interviewerNormalized.length);
    if (longerLength === 0 || shorterLength / longerLength < 0.65) return false;
    const similarity = 1 - (levenshtein(userNormalized, interviewerNormalized) / longerLength);
    return similarity >= 0.82;
}

function collapseDuplicatedUtterance(text: string): string | null {
    const matches = [...text.matchAll(/\S+/g)];
    if (matches.length < 6 || matches.length % 2 !== 0) return null;
    const half = matches.length / 2;
    for (let i = 0; i < half; i++) {
        if (normalizedWord(matches[i][0]) !== normalizedWord(matches[i + half][0])) return null;
    }
    const secondStart = matches[half].index;
    return typeof secondStart === 'number' ? text.slice(0, secondStart).trim() : null;
}

function levenshtein(a: string, b: string): number {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    const prev = Array.from({ length: b.length + 1 }, (_, index) => index);
    const next = new Array<number>(b.length + 1);
    for (let i = 1; i <= a.length; i++) {
        next[0] = i;
        for (let j = 1; j <= b.length; j++) {
            next[j] = Math.min(
                next[j - 1] + 1,
                prev[j] + 1,
                prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
            );
        }
        for (let j = 0; j <= b.length; j++) prev[j] = next[j];
    }
    return prev[b.length];
}

/**
 * Extract a compact glossary of user-specific names from attached material.
 * This deliberately favors names introduced by resume-style action verbs over
 * every capitalized word, which would turn ordinary sentence starts into STT
 * correction candidates.
 */
export function extractPreferredTranscriptTerms(labels: string[]): string[] {
    const terms: string[] = [];
    const seen = new Set<string>();
    for (const label of labels) {
        const base = label
            .replace(/\.[A-Za-z0-9]{1,8}$/g, '')
            .replace(/[_/\\-]+/g, ' ')
            .trim();
        for (const raw of base.split(/\s+/)) {
            const term = cleanTerm(raw);
            const key = normalizedWord(term);
            if (!term || term.length < 2 || term.length > 20 || LABEL_STOP_WORDS.has(key) || seen.has(key)) continue;
            // Labels are user-authored metadata, but keep ordinary lowercase
            // connective words out of Scribe's scarce 50-keyterm budget.
            if (!/^[A-Z0-9]/.test(term) && !/[A-Z0-9]/.test(term.slice(1))) continue;
            seen.add(key);
            terms.push(term);
        }
    }
    return terms.slice(0, 24);
}

function stringList(value: unknown): string[] {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) return value.flatMap(stringList);
    if (value && typeof value === 'object') return Object.values(value).flatMap(stringList);
    return [];
}

/**
 * Names and technologies from the Profile Intelligence résumé. Lowercase
 * brands ('hiringbae', 'pgvector') never pass ACTION_NAME_RE, so without this
 * Scribe gets no keyterm for them and hears "Haringey" / "Gvector".
 * Names: employers and project names (whole when they fit a keyterm), plus
 * inner-capital/digit tokens of longer ones ('iMorph'). Terms: single-token
 * brand-cased technologies; Python/Docker/Kubernetes are already heard right.
 */
export function extractOwnTranscriptTerms(resume: unknown): OwnTranscriptTerms {
    const r = (resume && typeof resume === 'object' ? resume : {}) as Record<string, any>;
    const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
    const clean = (values: unknown[]): string[] => values
        .filter((value): value is string => typeof value === 'string')
        .map(cleanTerm)
        .filter(Boolean);
    const employers = clean(list(r.experience).map(e => e?.company));
    const labels = [...employers, ...clean(list(r.projects).map(p => p?.name))];
    // Project technologies first: a long skills list must not evict them.
    const tech = [...list(r.projects).flatMap(p => stringList(p?.technologies)), ...stringList(r.skills), ...stringList(r.skills_flat)]
        .map(cleanTerm)
        .filter(Boolean);
    const seen = new Set<string>();
    const take = (out: string[], term: string): void => {
        const key = normalizedWord(term);
        if (!key || term.length > 20 || GENERIC_TERMS.has(term) || seen.has(key)) return;
        seen.add(key);
        out.push(term);
    };
    const names: string[] = [];
    for (const label of labels) {
        take(names, label);
        for (const token of label.split(/\s+/)) if (/[a-z][A-Z]|\d/.test(token)) take(names, cleanTerm(token));
    }
    const terms: string[] = [];
    for (const term of tech) if (!/\s/.test(term) && BRAND_CASED_RE.test(term)) take(terms, term);
    return {
        // ponytail: worst case 8 + 8 own + 24 label + 3 O(…) = 43 of the 48
        // keyterm slots, so at least 5 stay for action names (BaeMemory, Oz);
        // lower the label cap when own terms are present if that bites.
        ownNames: names.slice(0, 8),
        ownEmployers: employers,
        ownTerms: terms.slice(0, 8),
        ownKnown: [...labels, ...labels.flatMap(label => label.split(/\s+/)), ...tech],
        ownTexts: typeof r._raw_text === 'string' && r._raw_text ? [r._raw_text] : [],
    };
}

export function extractTranscriptReferenceTerms(referenceTexts: string[], preferredTerms: string[] = []): string[] {
    const terms: string[] = [];
    const seen = new Set<string>();
    for (const preferred of preferredTerms) {
        const term = cleanTerm(preferred);
        const key = normalizedWord(term);
        if (!term || term.length > 20 || GENERIC_TERMS.has(term) || seen.has(key)) continue;
        seen.add(key);
        terms.push(term);
    }
    for (const text of referenceTexts) {
        ACTION_NAME_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = ACTION_NAME_RE.exec(text)) !== null) {
            const term = cleanTerm(match[1]);
            const key = term.toLowerCase();
            if (!term || GENERIC_TERMS.has(term) || seen.has(key)) continue;
            seen.add(key);
            terms.push(term);
        }
    }
    return terms.slice(0, 48);
}

export function buildTranscriptBiasPrompt(referenceTexts: string[], preferredTerms: string[] = []): string {
    const terms = extractTranscriptReferenceTerms(referenceTexts, preferredTerms);
    if (!terms.length) return '';
    return `Names and technical terms: ${terms.join(', ')}.`.slice(0, 900);
}

function replaceContextualPreferredName(text: string, preferredTerms: string[]): { text: string; term: string } | null {
    const cue = /\b([A-Za-z][A-Za-z'\u2019.-]{1,20})\s+(role|interview|team|company|organization|employer)\b/i;
    const match = cue.exec(text);
    if (!match || isKnownTerm(match[1], preferredTerms)) return null;
    const suspect = normalizedWord(match[1]);
    const matches = preferredTerms.filter(term => {
        const candidate = normalizedWord(term);
        if (candidate.length < 3 || candidate.length > 12) return false;
        if (Math.abs(candidate.length - suspect.length) > 4) return false;
        if (candidate.slice(0, 2) !== suspect.slice(0, 2)) return false;
        // An inflection of the term is a real word, not a mishearing: the JD
        // title "AI Engineer" turned "Engineering team" into "Engineer team"
        // (2026-10-20). Mishearings like "forward" → "Ford" don't nest.
        if (suspect.startsWith(candidate) || candidate.startsWith(suspect)) return false;
        return levenshtein(candidate, suspect) <= 3;
    });
    if (matches.length !== 1) return null;
    return {
        text: text.replace(cue, `${matches[0]} ${match[2]}`),
        term: matches[0],
    };
}

function activeTopicTerm(previousAssistantText: string, terms: string[]): string | null {
    const lower = previousAssistantText.toLowerCase();
    let best: { term: string; index: number } | null = null;
    for (const term of terms) {
        const index = lower.indexOf(term.toLowerCase());
        if (index < 0) continue;
        if (!best || index < best.index) best = { term, index };
    }
    return best?.term ?? null;
}

function isKnownTerm(value: string, terms: string[]): boolean {
    const normalized = normalizedWord(value);
    return terms.some(term => normalizedWord(term) === normalized);
}

function replaceNoisyProjectName(text: string, topic: string, terms: string[]): string | null {
    const projectPhrase = /\b(my|the)\s+([A-Za-z][A-Za-z'\u2019.-]{1,24})\s+(project|build)\b/i;
    const match = projectPhrase.exec(text);
    if (!match || isKnownTerm(match[2], terms)) return null;

    const suspect = match[2];
    const topicNormalized = normalizedWord(topic);
    const suspectNormalized = normalizedWord(suspect);
    const hasRecognitionArtifact = /['\u2019]/.test(suspect);
    const resemblesShortName = topicNormalized.length <= 4
        && suspectNormalized.length <= 8
        && levenshtein(topicNormalized, suspectNormalized) <= 2;
    if (!hasRecognitionArtifact && !resemblesShortName) return null;

    return text.replace(projectPhrase, `${match[1]} ${topic} ${match[3]}`);
}

function replaceShortReferenceName(text: string, terms: string[]): { text: string; term: string } | null {
    const cue = /\b(about|called|named)\s+([A-Za-z][A-Za-z'\u2019.-]{1,12})\b/i;
    const match = cue.exec(text);
    if (!match || isKnownTerm(match[2], terms)) return null;
    const suspect = normalizedWord(match[2]);
    // A cue such as "tell me about your experience" is ordinary grammar, not
    // a noisy proper name. Short project names (especially "Oz") have a wide
    // enough edit-distance allowance to otherwise consume common pronouns.
    if (new Set([
        'a', 'an', 'the', 'my', 'our', 'your', 'his', 'her', 'their',
        'this', 'that', 'these', 'those', 'it', 'its', 'me', 'us', 'you',
        'him', 'them',
    ]).has(suspect)) return null;
    const matches = terms.filter(term => {
        const candidate = normalizedWord(term);
        return candidate.length >= 2 && candidate.length <= 4
            && suspect.length <= 8
            && levenshtein(candidate, suspect) <= (candidate.length <= 2 ? 3 : 2);
    });
    if (matches.length !== 1) return null;
    return {
        text: text.replace(cue, `${match[1]} ${matches[0]}`),
        term: matches[0],
    };
}

/** First letter + consonant skeleton: 'haringey' → 'hrng', 'hiringbae' → 'hrngb'. */
function soundSkeleton(word: string): string {
    return word[0] + word.slice(1).replace(/[aeiouyhw]/g, '').replace(/(.)\1+/g, '$1');
}

/**
 * Repairs a mid-sentence capitalised word that STT made of the user's own
 * brand-cased résumé name or technology ("leaving Haringey" → "Hiringbae",
 * "choose Gvector" → "pgvector"). No cue word is needed, so the guards are
 * strict: brand-cased targets only (a Title-case employer such as Notion or
 * Stripe stays a keyterm — "Motion"/"Strive" are real words), never a prefix
 * or inflection, a unique hit, and never a word the user's own text contains.
 */
function replaceOwnTermNearMiss(text: string, context: TranscriptCorrectionContext): { text: string; term: string } | null {
    const names = context.ownNames ?? [];
    const employers = context.ownEmployers ?? [];
    const own = [...names, ...(context.ownTerms ?? [])];
    // An all-lowercase project name is often an English word ('tracker',
    // 'scheduler'); only an employer's is a target ('hiringbae').
    const lowerName = (term: string): boolean => names.includes(term) && /^[a-z0-9]+$/.test(term);
    const candidates = own.filter(term => !/\s/.test(term) && normalizedWord(term).length >= 6 && BRAND_CASED_RE.test(term)
        && (!lowerName(term) || employers.includes(term)));
    if (!candidates.length) return null;
    const known = [...own, ...(context.ownKnown ?? []), ...(context.preferredTerms ?? [])];
    const ownTexts = [...(context.referenceTexts ?? []), ...(context.ownTexts ?? [])];
    // An all-lowercase name is emitted capitalised: turn-classifier detects
    // entities by capitals, and "leaving hiringbae" drops the résumé from
    // retrieval. Technologies keep canonical casing ('pgvector').
    const emit = (term: string): string => (lowerName(term)
        ? term[0].toUpperCase() + term.slice(1)
        : term);
    const replaced: string[] = [];
    let corrected = text.replace(/\b[A-Z][a-z]{3,}\b/g, (word: string, offset: number, whole: string) => {
        // ponytail: mid-sentence capitals only (STT capitalizes every sentence
        // start: "Amazing", "Being", "Storage"); residual = real proper nouns
        // near an own name (Llama→ollama, Papal→PayPal, Harangue→Hiringbae).
        if (/(^|[.!?:;"“]\s*)$/.test(whole.slice(0, offset)) || isKnownTerm(word, known)) return word;
        const suspect = normalizedWord(word);
        const hits = candidates.filter(term => {
            const candidate = normalizedWord(term);
            if (candidate.startsWith(suspect) || suspect.startsWith(candidate)) return false;
            const distance = levenshtein(candidate, suspect);
            if (distance <= 1) return true;
            // Names only, lowercase-led or digit spellings only: inner-capital
            // brands (McDonald's, LinkedIn) STT already writes right, so one
            // edit is all that reaches them (Macdonald, Linden stay).
            if (!names.includes(term) || !/^[a-z]|\d/.test(term)) return false;
            // Sound-alike with a different vowel pattern.
            const a = soundSkeleton(candidate);
            const b = soundSkeleton(suspect);
            return a[0] === b[0] && a.length >= 4 && b.length >= 4
                && Math.abs(a.length - b.length) <= 1 && levenshtein(a, b) <= 1
                && distance <= Math.floor(0.45 * Math.max(candidate.length, suspect.length));
        });
        if (hits.length !== 1 || ownTexts.some(ref => new RegExp(`\\b${word}\\b`, 'i').test(ref))) return word;
        replaced.push(hits[0]);
        return emit(hits[0]);
    });
    // Scribe can return the keyterm spelling itself; capitalise it the same way.
    for (const name of candidates) {
        if (emit(name) === name) continue;
        // Not inside a domain, email or URL path ('hiringbae.com', 'github.com/hiringbae').
        const next = corrected.replace(new RegExp(`(?<![/@.])\\b${name}\\b(?!\\.\\w)`, 'g'), emit(name));
        if (next !== corrected) replaced.push(name);
        corrected = next;
    }
    return replaced.length ? { text: corrected, term: replaced[0] } : null;
}

/**
 * Conservatively repairs a final STT segment using the active conversation and
 * attached reference material. It never invents a name: every replacement must
 * occur in the user's attachment. Project-topic repair uses either the active
 * answer topic or the attachment's single unambiguous short project name.
 */
export function correctTranscriptFromContext(
    text: string,
    context: TranscriptCorrectionContext,
): TranscriptCorrectionResult {
    const trimmed = text.trim();
    if (!trimmed) return { text, changed: false };
    const collapsed = collapseDuplicatedUtterance(trimmed);
    if (collapsed && collapsed !== trimmed) {
        return { text: collapsed, changed: true, reason: 'duplicate-utterance' };
    }
    const statusCorrected = normalizeTechnicalStatusCode(trimmed);
    if (statusCorrected !== trimmed) {
        return { text: statusCorrected, changed: true, replacement: '503', reason: 'technical-status-code' };
    }
    // The own-term repair chains into the older rules: "the Oss project at
    // hiringbae" needs both. A later rule's reason wins when both fire.
    const own = replaceOwnTermNearMiss(trimmed, context);
    const base = own?.text ?? trimmed;
    const ownResult: TranscriptCorrectionResult | null = own
        ? { text: base, changed: true, replacement: own.term, reason: 'own-term-near-miss' }
        : null;
    const preferredTerms = context.preferredTerms ?? [];
    const terms = extractTranscriptReferenceTerms(context.referenceTexts ?? [], preferredTerms);
    if (!terms.length) return ownResult ?? { text, changed: false };

    const preferredName = replaceContextualPreferredName(base, preferredTerms);
    if (preferredName && preferredName.text !== base) {
        return {
            text: preferredName.text,
            changed: true,
            replacement: preferredName.term,
            reason: 'contextual-preferred-name',
        };
    }

    const previous = context.previousAssistantText?.trim() ?? '';
    if (previous) {
        const topic = activeTopicTerm(previous, terms);
        if (topic) {
            const corrected = replaceNoisyProjectName(base, topic, terms);
            if (corrected && corrected !== base) {
                return { text: corrected, changed: true, replacement: topic, reason: 'active-project-topic' };
            }
        }
    }

    const shortProjectTerms = terms.filter(term => {
        const normalized = normalizedWord(term);
        return normalized.length >= 2 && normalized.length <= 4;
    });
    if (shortProjectTerms.length === 1) {
        const corrected = replaceNoisyProjectName(base, shortProjectTerms[0], terms);
        if (corrected && corrected !== base) {
            return {
                text: corrected,
                changed: true,
                replacement: shortProjectTerms[0],
                reason: 'unique-short-project-name',
            };
        }
    }

    const shortName = replaceShortReferenceName(base, terms);
    if (shortName && shortName.text !== base) {
        return { text: shortName.text, changed: true, replacement: shortName.term, reason: 'short-reference-name' };
    }

    return ownResult ?? { text: trimmed, changed: false };
}
