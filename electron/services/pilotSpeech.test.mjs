// An invite includes live transcription by ElevenLabs through the OpenHelp server. A speech
// service picked earlier, or chosen after the server refused audio, must not take an invited
// user's meetings somewhere else. No platform branch here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { speechProvider } from './pilotSpeech.ts';

test('an invited user is transcribed by ElevenLabs through OpenHelp, whatever was saved before', () => {
  for (const saved of ['local-whisper', 'soniox', 'google', 'deepgram', 'elevenlabs', 'none', undefined]) {
    assert.equal(speechProvider(saved, { pilot: true, hasInviteKey: true }), 'openhelp', String(saved));
  }
});

test('before an invite is entered, the saved choice stands', () => {
  assert.equal(speechProvider('local-whisper', { pilot: true, hasInviteKey: false }), 'local-whisper');
  assert.equal(speechProvider(undefined, { pilot: true, hasInviteKey: false }), 'none');
});

test('builds made from source keep the speech service their user picked', () => {
  assert.equal(speechProvider('deepgram', { pilot: false, hasInviteKey: true }), 'deepgram');
});
