// The launcher says "Search or ask anything", so generic interview questions
// should not pay for a cross-meeting retrieval pass before normal chat starts.
const MEETING_MEMORY_QUERY_RE = /\b(?:meeting|meetings|transcript|transcripts|action items?|meeting notes?)\b|\b(?:last|previous|past|earlier)\s+(?:call|conversation|interview)\b|\bwhat did (?:we|you|they) (?:discuss|say|mention|decide|talk about)\b|\b(?:we|you|they) (?:discussed|said|mentioned|decided)\b/i;

export function shouldSearchMeetingMemory(question) {
  return MEETING_MEMORY_QUERY_RE.test(String(question || '').trim());
}
