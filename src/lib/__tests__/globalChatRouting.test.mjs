import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldSearchMeetingMemory } from '../globalChatRouting.mjs';

describe('globalChatRouting', () => {
  test('routes generic and profile questions directly to chat', () => {
    assert.equal(shouldSearchMeetingMemory('Explain arrays versus linked lists'), false);
    assert.equal(shouldSearchMeetingMemory('What did I build at Oz?'), false);
  });

  test('routes explicit meeting-memory questions through global RAG', () => {
    assert.equal(shouldSearchMeetingMemory('What did we discuss in the last meeting?'), true);
    assert.equal(shouldSearchMeetingMemory('Find the action items from my meeting notes'), true);
    assert.equal(shouldSearchMeetingMemory('What did they decide earlier?'), true);
  });
});
