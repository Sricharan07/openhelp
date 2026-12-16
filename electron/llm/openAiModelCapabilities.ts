/**
 * OpenAI's model catalogue mixes chat, audio, transcription, image-generation,
 * search, and agent-specialized models. A `gpt-` prefix alone therefore says
 * nothing about whether an id can be sent to Chat Completions with an image.
 *
 * Keep this negative capability filter shared by discovery, dispatch, and the
 * UI capability gate. The models endpoint does not expose endpoint/modalities,
 * so accepting every GPT-looking id is less reliable than rejecting known
 * specialized families and pinning normal chat families.
 */
const NON_CHAT_MODEL_MARKER = /(?:^|[-_.\/])(audio|codex|computer-use|deep-research|embedding|embeddings|image|images|moderation|realtime|search|transcribe|tts|video|whisper)(?:$|[-_.\/])/i;

export function isOpenAiChatCompletionModel(modelId: string): boolean {
  const lower = (modelId || '').trim().toLowerCase();
  if (!/^(?:gpt-|chatgpt-|o\d(?:-|$))/.test(lower)) return false;
  if (lower.includes('instruct')) return false;
  return !NON_CHAT_MODEL_MARKER.test(lower);
}

export function openAiSupportsVision(modelId: string): boolean {
  if (!isOpenAiChatCompletionModel(modelId)) return false;
  const lower = modelId.toLowerCase();
  return lower.startsWith('gpt-4o')
    || lower.startsWith('chatgpt-4o')
    || lower.startsWith('gpt-4.1')
    || lower.startsWith('gpt-5')
    || lower.startsWith('gpt-6')
    || lower.startsWith('gpt-4-turbo')
    || lower.startsWith('gpt-4-vision');
}
