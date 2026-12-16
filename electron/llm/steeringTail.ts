// electron/llm/steeringTail.ts
//
// Live session D (2026-08-23), press 1: the interviewer said "Hey Even, good
// to meet you." and the suggested reply was "Hey, great to meet you too.
// Thanks for taking the time to chat today. Where would you like to start?"
// — a ChatGPT-style HOST closer. In an interview or meeting the OTHER side
// sets the agenda; the candidate greeting back and then steering the
// conversation reads wrong every time.
//
// Two layers fix it: a prompt rule in the spoken-voice contract (the other
// side leads), and this deterministic repair for the turns where the model
// slips anyway. The strip is deliberately narrow — it fires only on
// SMALL-TALK turns (greeting / pleasantry, short), and only removes a
// TRAILING question that matches a known steering shape. A substantive
// answer that legitimately ends in a question is never touched, because
// substantive turns never enter this path.

import { SOCIAL_PLEASANTRY } from './questionShapes';
import { splitGistLine, GIST_MARKER } from './promptSystemV2';

// Live 2026-10-22: "Hi, Alex. Thanks for joining us today. I'm on the AI
// Governance Engineering Team here at State Street." (18 words) missed the old
// 12-word cap and got a 55-word pitch, while the old "starts with Hi" rule
// called "Hi, can you tell me about yourself?" small talk. Now a turn is small
// talk only when EVERY clause is social ritual and NO clause carries an ask.
// The greeting / thanks / self-intro shapes below are the ones SOCIAL_PLEASANTRY
// (a commute/weather/how-are-you list) deliberately does not cover.
const GREETING_CLAUSE_RE = /^(?:hi|hey|hello|welcome(?: back)?|good (?:morning|afternoon|evening))(?: there| everyone| all| again)?$/i;
const NAMED_GREETING_RE = /^(?:[Hh]i|[Hh]ey|[Hh]ello|[Ww]elcome|[Gg]ood (?:morning|afternoon|evening))(?: [A-Z][\w'-]*){1,2}$/; // case-sensitive name
const NAME_RE = /^[A-Z][\w'-]*(?: [A-Z][\w'-]*)?$/; // bare name, only right after a greeting clause
const INTRO_NAME_RE = /^(?:[Aa]nd |[Ss]o )?(?:[Mm]y name is|I'm|I am|[Tt]his is) [A-Z][\w'-]*(?: [A-Z][\w'-]*)?$/;
// ponytail: closed tail vocabulary; an unusual tail is a safe miss (normal budget), never a swallowed ask
const PLACE = String.raw`(?: here)?(?: at [\w&'-]+(?: [\w&'-]+){0,2})?`;
const TAIL = String.raw`(?: (?:us|me|today|again|in person|with us|this (?:morning|afternoon|evening)))*` + PLACE;
const ORG = String.raw`(?:the |our )?(?:[\w&'-]+ ){0,5}(?:team|group|org|organization|department|division)` + PLACE;
const SOCIAL_CLAUSE_RE = new RegExp(String.raw`^(?:and |so |well )?(?:` + [
  String.raw`(?:thanks|thank you)(?: so much| very much)?(?: for (?:joining|coming(?: in)?|being here|making (?:the )?time|taking (?:the )?time|your time|having me))?` + TAIL,
  String.raw`(?:it's |it is )?(?:really |so )?(?:nice|good|great|lovely|a pleasure|pleasure) to (?:meet|see|have|finally meet) you` + TAIL,
  String.raw`how are you(?: doing)?(?: today)?`, String.raw`how(?:'s| is) (?:it going|everything|things)(?: going)?(?: today| so far)?`,
  String.raw`(?:i'm|i am|we're|we are) (?:on|with|from|in|part of) ${ORG}`,
  String.raw`i (?:lead|run|manage|head|work on|work in) ${ORG}`,
  String.raw`i'll be (?:your interviewer|interviewing you)(?: today)?`,
].join('|') + ')$', 'i');
// Any ask anywhere in a clause disqualifies it. "how" counts only past the
// clause lead, so "how are you" stays social but "Hey How's Kafka?" is not a named greeting.
const ASK_RE = /\b(?:tell|walk|talk|take) (?:me|us)\b|\b(?:describe|explain|elaborate|share|introduce|yourself|let's|start with|curious|wondering|interested|can you|could you|would you|will you|do you|did you|have you|what|why|which|when|where|who)\b|(?<!^(?:and |so |well )?)\bhow\b/i;
// Social questions that would trip ASK_RE ("what", "have you"). Whole-clause only,
// so "What's up with the retry logic?" stays an ask.
const SOCIAL_QUESTION_RE = /^(?:and |so |well )?(?:what's up|how have you been(?: doing)?|how was your (?:night|evening))$/i;
// What may follow a SOCIAL_PLEASANTRY match: "How are you doing with the second approach?" is a question.
const PLEASANTRY_REST_RE = /^(?:\s|today|so far|this (?:morning|afternoon|week)|going|been)*$/i;
const SMALL_TALK_MAX_WORDS = 40; // ponytail: regex heuristic; a miss falls back to the normal answer budget

function isSocialClause(c: string, nameOk: boolean): boolean {
  const p = c.match(SOCIAL_PLEASANTRY);
  if (p) return PLEASANTRY_REST_RE.test(c.replace(p[0], ''));
  if (SOCIAL_QUESTION_RE.test(c)) return true;
  if (ASK_RE.test(c)) return false;
  return GREETING_CLAUSE_RE.test(c) || NAMED_GREETING_RE.test(c) || INTRO_NAME_RE.test(c) || SOCIAL_CLAUSE_RE.test(c) || (nameOk && NAME_RE.test(c));
}

/** True when the turn is small talk: every clause a greeting, pleasantry or self-intro, none an ask. */
export function isSmallTalkTurn(question: string | null | undefined): boolean {
  const q = String(question ?? '').replace(/[’‘]/g, "'").trim();
  if (!q || q.split(/\s+/).length > SMALL_TALK_MAX_WORDS) return false;
  // Each clause keeps whether it was asked: a bare capitalized phrase after a
  // greeting is a name ("Hi, Alex.") unless it is a question ("Hi. Kafka Streams?").
  const clauses = (q.match(/[^.!?,;:]+[.!?,;:]*/g) || [])
    .map((raw) => ({ text: raw.replace(/[.!?,;:]+$/, '').trim(), asked: raw.includes('?') }))
    .filter((c) => c.text);
  return clauses.length > 0 && clauses.every((c, i) =>
    isSocialClause(c.text, i > 0 && !c.asked && GREETING_CLAUSE_RE.test(clauses[i - 1].text)));
}

/** Host-style steering closers. Each must match a WHOLE trailing sentence. */
const STEERING_TAIL_RES: RegExp[] = [
  /^where would you like to (?:start|begin|kick (?:things )?off)\b[^.?!]*\?$/i,
  /^what would you like to (?:discuss|cover|talk about|start with|dive into|focus on|go over)\b[^.?!]*\?$/i,
  /^(?:so,?\s+)?what(?:'s| is) on (?:your|the) agenda\b[^.?!]*\?$/i,
  /^how can I help\b[^.?!]*\?$/i,
  /^what can I (?:do for you|help you with)\b[^.?!]*\?$/i,
  /^shall we (?:get started|start|begin|dive in|jump in)\b[^.?!]*\?$/i,
  /^(?:is there\s+)?any(?:thing|where) (?:specific\s+)?you(?:'d| would) like (?:me\s+)?to (?:start|begin|cover|focus)\b[^.?!]*\?$/i,
];

export interface SteeringTailResult {
  text: string;
  repaired: boolean;
}

/**
 * Remove a trailing steering question from a small-talk reply. Runs at most
 * twice (a slip occasionally stacks two closers); keeps the original when
 * stripping would empty the answer.
 */
export function stripSteeringTail(answer: string): SteeringTailResult {
  const original = String(answer ?? '');
  const trimmed = original.trim();
  if (!trimmed || trimmed.startsWith('```')) return { text: original, repaired: false };

  // Code-review 2026-08-23: a trailing [[GIST]] line made this a NO-OP — the
  // gist line became the "last sentence", matched no steering shape, and the
  // closer shipped on every >40-word small-talk reply (the prompt contract
  // mandates a gist there). Split the gist off first, strip the closer from
  // the BODY, then reattach the gist on its own line (splitGistLine only
  // honors a marker that starts a line, so it must never be joined inline).
  const { body, gist } = splitGistLine(trimmed);
  let t = body.trim();
  if (!t) return { text: original, repaired: false };

  let repaired = false;
  for (let pass = 0; pass < 2; pass++) {
    const sentences = t.split(/(?<=[.!?…])\s+/);
    const last = (sentences[sentences.length - 1] || '').trim();
    if (!STEERING_TAIL_RES.some((re) => re.test(last))) break;
    const rest = sentences.slice(0, -1).join(' ').trim();
    if (!rest) break; // the whole reply was the steering question — fail open
    t = rest;
    repaired = true;
  }
  if (!repaired) return { text: original, repaired: false };
  return { text: gist ? `${t}\n${GIST_MARKER} ${gist}` : t, repaired: true };
}
