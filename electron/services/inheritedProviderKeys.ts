const PROVIDER_KEY = /^(?:(?:GEMINI|GOOGLE|GROQ|OPENAI|CLAUDE|ANTHROPIC|DEEPSEEK|NVIDIA_NIM)_API_KEY(?:_\d+)?|ANTHROPIC_AUTH_TOKEN)$/i;

/**
 * Forget provider keys that other programs saved on this computer. In the installed app a
 * provider is used only when its key was entered in Settings; otherwise the conversation and
 * the screen could go to a company the person never chose here. Development builds keep theirs,
 * which come from .env.
 */
export function dropInheritedProviderKeys(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) if (PROVIDER_KEY.test(name)) delete env[name];
}
