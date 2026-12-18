import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spokenTranscript, transcriptCopyText } from '../meetingTranscript.mjs';

const at = (ms) => `t${ms}`;
const meeting = [
  { speaker: 'interviewer', text: 'What do you see yourself doing on this team?', timestamp: 1 },
  { speaker: 'assistant', text: 'I would bring my data science background to power analysis.', timestamp: 2 },
  { speaker: 'user', text: 'I want to build tools that compare power runs.', timestamp: 3 },
  { speaker: 'system', text: 'Recording resumed', timestamp: 4 },
];

describe('the copied transcript is what was said in the meeting', () => {
  test("OpenHelp's suggested answers are not copied as something the interviewer said", () => {
    assert.equal(
      transcriptCopyText(meeting, {}, at),
      '[t1] Speaker 1: What do you see yourself doing on this team?\n' +
      '[t3] Me: I want to build tools that compare power runs.',
    );
  });

  test('renamed speakers are copied with their new names', () => {
    assert.equal(
      transcriptCopyText(meeting, { speaker_1: 'Hiring manager', me: 'Naveen' }, at),
      '[t1] Hiring manager: What do you see yourself doing on this team?\n' +
      '[t3] Naveen: I want to build tools that compare power runs.',
    );
  });

  test('the screen and the copy show the same lines', () => {
    assert.deepEqual(spokenTranscript(meeting).map((line) => line.timestamp), [1, 3]);
  });
});
