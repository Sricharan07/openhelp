/**
 * What a saved meeting transcript shows and copies: the lines people said.
 * OpenHelp's own answers and notices are stored alongside them but were never
 * spoken, so they belong in the Usage tab, not in the transcript.
 */

const NOT_SPOKEN = new Set(['system', 'ai', 'assistant', 'model']);

/** The lines people said, in order. */
export function spokenTranscript(transcript) {
  return (Array.isArray(transcript) ? transcript : [])
    .filter((line) => !NOT_SPOKEN.has(String(line?.speaker ?? '').toLowerCase()));
}

/** The id a rename is saved under: 'me', 'speaker_1' for the other side, or a slug of a name. */
export function speakerId(speaker) {
  const lower = String(speaker ?? '').toLowerCase();
  if (/^(user|me)$/.test(lower)) return 'me';
  if (/^(interviewer|them|other)$/.test(lower)) return 'speaker_1';
  return lower.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'unknown';
}

/** The name shown for a speaker, honoring renames. */
export function speakerName(speaker, labels = {}) {
  const id = speakerId(speaker);
  if (labels?.[id]) return labels[id];
  if (id === 'me') return 'Me';
  if (id === 'speaker_1') return 'Speaker 1';
  return speaker || 'Speaker';
}

/** The transcript as copied to the clipboard: one "[time] Name: text" line per spoken line. */
export function transcriptCopyText(transcript, labels, formatTime) {
  return spokenTranscript(transcript)
    .map((line) => `[${formatTime(line.timestamp)}] ${speakerName(line.speaker, labels)}: ${line.text}`)
    .join('\n');
}
