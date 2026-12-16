export interface AnswerRetrievalScope {
  readonly currentSessionId: string;
  readonly allowPastMeetings: false;
}

/** Every live answer is fail-closed to the UUID of the meeting in progress. */
export function currentSessionAnswerScope(currentSessionId: string): AnswerRetrievalScope {
  const id = String(currentSessionId ?? '').trim();
  if (!id) throw new Error('current_session_id_required');
  return Object.freeze({ currentSessionId: id, allowPastMeetings: false });
}
