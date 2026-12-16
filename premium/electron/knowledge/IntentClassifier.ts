export type IntentType =
  | 'intro' | 'profile_detail' | 'behavioral' | 'technical' | 'coding'
  | 'negotiation' | 'company_research' | 'jd_fit' | 'general';

const CANDIDATE_REF_REGEX = /\b(i|i've|i'm|i'd|i'll|my|mine|myself|me|we|our|ours|us|you|your|yours|yourself|you've|you're|you'd|you'll)\b/i;
const TECHNICAL = /\b(?:algorithm|api|array|async|bfs|cache|class|closure|concurren|database|deadlock|dfs|function|hash\s?map|heap|index|isolation|linked list|mutex|process(?:es)?|queue|race condition|recursion|semaphore|sql|stack|tcp|thread|time complexity|transaction|tree|udp|websocket)\b/i;
const CODING = /\b(?:code|coding|implement|solve|write a function|two sum|reverse a string)\b/i;
const PROFILE = /\b(?:my|your)\s+(?:achievements?|background|certifications?|education|experience|projects?|resume|skills?|strengths?|work)|\b(?:have|did)\s+(?:i|you)\b|\bwhere did (?:i|you) (?:study|go to school)\b/i;
export const INTRO_PATTERNS = [
  'tell me about yourself',
  'tell us a little about yourself',
  'introduce yourself',
  'introducing yourself',
  'self-introduction',
  'brief introduction of yourself',
  'brief self-intro',
  'who are you',
];
const INTRO = /\b(?:tell me about (?:yourself|myself)|introduce (?:yourself|myself)|what is (?:my|your) name|who am i|who are you)\b/i;
const BEHAVIORAL = /\b(?:tell me about a time|describe a (?:challenge|challenging|conflict)|leadership|strengths?|weaknesses?|why should (?:we|they) hire|good fit|right fit)\b/i;
const NEGOTIATION = /\b(?:salary|compensation|current ctc|expected ctc|expected salary|base salary|remuneration|signing bonus|counter\b.{0,24}\boffer|negotiate|negotiation)\b/i;
const AMBIGUOUS_COMP = /\b(?:what are (?:your|the) expectations|give me the number|a number in mind|how much|and you|what about the range|how about now|what works for you|current pay)\b/i;
const SELF_RATING = /\b(?:out of 10|scale of 1 to 10|rate yourself|coding levels?|how good are you)\b/i;
const FIT = /\b(?:fit (?:this|the) .*(?:role|job|jd)|why (?:am i|are you) a good fit|why should (?:we|they) hire|right fit)\b/i;
const JD = /\b(?:job description|\bjd\b|this (?:job|role)|role (?:require|am i applying)|company|what does this job require)\b/i;

const distance = (a: string, b: string): number => {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const old = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = old;
    }
  }
  return row[b.length];
};

const COMP_WORDS = ['salary', 'compensation', 'negotiation', 'remuneration'];

export const looksLikeGarbledComp = (text: string): boolean => {
  const words = String(text ?? '').toLowerCase().match(/[a-z]+/g) ?? [];
  for (const word of words) {
    if (COMP_WORDS.includes(word)) continue;
    for (const target of COMP_WORDS) {
      const max = target.length >= 10 ? 2 : 1;
      if (Math.abs(word.length - target.length) <= max && distance(word, target) <= max) return true;
    }
  }
  return false;
};

export const classifyIntent = (question: string): IntentType => {
  const q = String(question ?? '').trim();
  const topicScopedExperience = /\b(?:my|your)\s+(?:experience|background)\s+(?:in|with|on|for|at|as|mentoring|leading)\b/i.test(q);
  const bareIdentity = /^(?:what(?:'s| is) (?:my|your) (?:experience|background|name|role)|how much experience|what company do you work for)\s*[?.!]*$/i.test(q);
  if (!topicScopedExperience && (INTRO.test(q) || INTRO_PATTERNS.some((pattern) => q.toLowerCase().includes(pattern)) || bareIdentity)) return 'intro';
  if (NEGOTIATION.test(q)) return 'negotiation';
  if (FIT.test(q)) return 'jd_fit';
  if (PROFILE.test(q)) return 'profile_detail';
  if (BEHAVIORAL.test(q)) return 'behavioral';
  if (CODING.test(q)) return 'coding';
  if (TECHNICAL.test(q)) return 'technical';
  if (JD.test(q)) return 'jd_fit';
  return 'general';
};

export const classifyIntentWithContext = (
  question: string,
  context: { recentIntentWasNegotiation?: boolean; negotiationActive?: boolean; recentInterviewerComp?: boolean } = {},
): IntentType => {
  const base = classifyIntent(question);
  if (base !== 'general') return base;
  if (looksLikeGarbledComp(question)) return 'negotiation';
  const sticky = context.recentIntentWasNegotiation || context.negotiationActive || context.recentInterviewerComp;
  if (sticky && AMBIGUOUS_COMP.test(question) && !SELF_RATING.test(question)) return 'negotiation';
  return base;
};

export const isGenericKnowledgeQuestion = (question: string): boolean => {
  const q = String(question ?? '');
  if (/\b(?:lecture|product expensive|sales pitch|pricing objection)\b/i.test(q)) return true;
  const intent = classifyIntent(q);
  return (intent === 'technical' || intent === 'coding') && !CANDIDATE_REF_REGEX.test(q);
};
