// The turn's own rules, restated at the end of the user turn — for every model.
//
// <final_check> was written as "the hard laws, restated at the recency position",
// but the V3 composer appends ~3K chars of rules after the persona prompt and the
// user turn then ends with evidence, so the last thing a model read before
// answering was résumé evidence, not the rules. GPT-6 Luna follows the earlier
// rules anyway; Claude Haiku 5.5 follows the most recent text: it answered
// clarify / follow-up-questions turns by copying the previous answer and said
// "the résumé doesn't give me figures…" aloud (2026-10-19/20) — although
// <context_policy> already says never to mention a résumé or notes. Repeating the
// turn's <active_action>, <voice_contract>, <context_policy> and <final_check>
// blocks here puts the same instructions in the same final position for every
// provider. The system prompt (and its cacheable prefix) is untouched.
//
// Spoken short answers also get their word budget restated as a sentence cap.
// Live 2026-10-20, Haiku ran 80-140 words against the planner's "roughly 40 to
// 60 words, hard ceiling 75": repeating the long LENGTH line changed nothing,
// while "at most N short spoken sentences" cut answers by about a quarter.

const BLOCK_RES = ['active_action', 'voice_contract', 'context_policy', 'final_check']
  .map((tag) => new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`));
// Emitted by AnswerPlanner.renderLengthDirectiveForPlan for SPOKEN_SHORT turns only.
const SPOKEN_SHORT_BUDGET_RE = /LENGTH: aim for about \d+s spoken — roughly \d+ to (\d+) words/;

export function withTurnReminder(userText: string, systemPrompt?: string): string {
  if (!systemPrompt) return userText;
  const blocks = BLOCK_RES.map((re) => systemPrompt.match(re)?.[0]).filter(Boolean) as string[];
  const maxWords = Number(userText.match(SPOKEN_SHORT_BUDGET_RE)?.[1]);
  // Only the six-section DSA contract starts at Approach.
  const dsaContract = /<coding_contract>[\s\S]*?## Approach/.test(systemPrompt);
  // A promoted screen-coding turn keeps its routed spoken LENGTH line; a sentence
  // cap next to the six-section contract made Haiku settle the conflict aloud
  // ("I'll keep it to the answer plus one concrete lesson.", live 2026-10-22).
  // Only the 15-word small-talk budget rounds to 1; the BRIEF/STANDARD/FULLER bands give 3/4/6.
  const n = Math.max(1, Math.round(maxWords / 15));
  if (maxWords && !dsaContract) blocks.push(`Answer in at most ${n} short spoken sentence${n === 1 ? '' : 's'} (about ${maxWords} words). Stop there.`);
  // Haiku narrated its routing before the contract ("This is a coding question,
  // so I'll use the coding contract's shape…") in 3 of 4 replays; this line made
  // it 0 of 4 (2026-10-20).
  if (dsaContract) blocks.push('Begin with the first heading of the coding contract; write nothing before it.');
  return blocks.length ? `${userText}\n\n<current_task>\n${blocks.join('\n')}\n</current_task>` : userText;
}
