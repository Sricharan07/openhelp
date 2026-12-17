// A key that another program saved on this computer is not a choice made in OpenHelp. One such
// GEMINI_API_KEY sent every live answer, with the screen, to Google instead of OpenHelp.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropInheritedProviderKeys } from './inheritedProviderKeys.ts';

test('provider keys saved on the computer are dropped, and everything else stays', () => {
  const env = {
    GEMINI_API_KEY: 'x', GEMINI_API_KEY_2: 'x', GOOGLE_API_KEY: 'x', GROQ_API_KEY: 'x', OPENAI_API_KEY: 'x',
    CLAUDE_API_KEY: 'x', ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'x', DEEPSEEK_API_KEY: 'x', NVIDIA_NIM_API_KEY: 'x',
    // Windows ignores case in these names.
    Gemini_Api_Key_3: 'x',
    Path: 'p', OPENHELP_API_URL: 'u', HINDSIGHT_API_KEY: 'h', OLLAMA_URL: 'o',
  };
  dropInheritedProviderKeys(env);
  assert.deepEqual(env, { Path: 'p', OPENHELP_API_URL: 'u', HINDSIGHT_API_KEY: 'h', OLLAMA_URL: 'o' });
});
