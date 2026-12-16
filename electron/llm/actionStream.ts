import type { LLMHelper } from '../LLMHelper';

export class ActionStreamInterruptedError extends Error {
    constructor() {
        super('Response interrupted. Any partial answer above is incomplete. Please try the action again.');
        this.name = 'ActionStreamInterruptedError';
    }
}

/** Preserve streamed text, but never treat a provider-truncated action as complete. */
export async function* streamAction(
    helper: LLMHelper,
    ...args: Parameters<LLMHelper['streamChatWithOutcome']>
): AsyncGenerator<string> {
    const { stream, outcome } = helper.streamChatWithOutcome(...args);
    yield* stream;
    if (outcome.truncated) throw new ActionStreamInterruptedError();
}
