// Compatibility hooks for existing UI call sites. No tracking or remote script loading.
export type ModelProviderType = 'cloud' | 'local';
export type AssistantMode = 'launcher' | 'overlay' | 'undetectable' | string;

export function detectProviderType(modelName: string): ModelProviderType {
    return modelName.toLowerCase().startsWith('ollama:') ? 'local' : 'cloud';
}

export const analytics = {
    initAnalytics(): void {},
    trackAppOpen(): void {},
    trackAppClose(): void {},
    trackAssistantStart(): void {},
    trackAssistantStop(): void {},
    trackModeSelected(_mode: AssistantMode): void {},
    trackModelUsed(_payload: { model_name: string; provider_type: ModelProviderType; latency_ms: number; tokens_used?: number }): void {},
    trackCopyAnswer(): void {},
    trackCommandExecuted(_commandType: string): void {},
    trackConversationStarted(): void {},
    trackCalendarConnected(): void {},
    trackMeetingStarted(): void {},
    trackMeetingEnded(): void {},
    trackPdfExported(): void {},
};
