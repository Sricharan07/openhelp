import { LLMHelper } from "../LLMHelper";
import { BRAINSTORM_MODE_PROMPT } from "./prompts";
import { TINY_BRAINSTORM_PROMPT } from "./tinyPrompts";
import { resolveV2SystemPrompt, v2TierForPromptTier } from "./promptSystemV2";
import { streamAction } from './actionStream';

export class BrainstormLLM {
    private llmHelper: LLMHelper;

    constructor(llmHelper: LLMHelper) {
        this.llmHelper = llmHelper;
    }

    /**
     * Generate a "thinking out loud" spoken script (streamed)
     * Context is passed directly as the user message so the LLM sees the problem.
     */
    async *generateStream(context: string, imagePaths?: string[], v3?: { system: string; user: string }, signal?: AbortSignal): AsyncGenerator<string> {
        if (!context.trim() && !imagePaths?.length) return;
        try {
            // V3 substitution — see AssistLLM.
        const promptOverride = v3?.system
                ?? resolveV2SystemPrompt({ action: 'brainstorm', tier: v2TierForPromptTier(this.llmHelper.getPromptTier()) })
                ?? (this.llmHelper.getPromptTier() === 'tiny' ? TINY_BRAINSTORM_PROMPT : BRAINSTORM_MODE_PROMPT);
            const fittedContext = v3?.user ?? (context ? this.llmHelper.fitContextForCurrentModel(context) : context);
            // ignoreKnowledgeMode=true — see ClarifyLLM.generate() for the full
            // rationale: `context` here is the problem/transcript blob passed
            // directly as the user message, not a real question being asked of the
            // candidate, so it must not go through the knowledge-mode intent gate.
            yield* streamAction(this.llmHelper, fittedContext, imagePaths, undefined, promptOverride, true,
                Boolean(v3), [], signal, undefined, v3 ? { v3Owned: true } : undefined);
        } catch (error) {
            console.error("[BrainstormLLM] Stream failed:", error);
            throw error;
        }
    }
}
