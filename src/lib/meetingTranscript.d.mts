export interface TranscriptLine {
  speaker: string;
  text: string;
  timestamp: number;
}

export function spokenTranscript<T extends TranscriptLine>(transcript: T[] | undefined | null): T[];

export function speakerId(speaker: string | undefined | null): string;

export function speakerName(speaker: string | undefined | null, labels?: Record<string, string>): string;

export function transcriptCopyText(
  transcript: TranscriptLine[] | undefined | null,
  labels: Record<string, string> | undefined,
  formatTime: (ms: number) => string,
): string;
