import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The candidate sanitizer turns "You have five years" into "I have five years". It also turned
// the candidate's "You're hiring a test engineer" into "I'm hiring a test engineer".
test('"you" said to the interviewer stays "you"; "you" said to the candidate becomes "I"', async () => {
  const { sanitizeCandidateAnswer } = await import(pathToFileURL(path.resolve('dist-electron/electron/llm/ProfileOutputValidator.js')).href);
  for (const s of ["You're hiring a Staff Test Engineer in Austin.", "You're looking for someone to own the production test strategy.",
    "You're building warehouse robots, and that is the work I've been doing.", 'Your role needs someone who can own production test.',
    "That's the test automation you're hiring for.", "I'd like to hear what you have planned for the first year.", 'You are scaling production in Monterrey.'])
    assert.equal(sanitizeCandidateAnswer(s).text, s);
  for (const [said, meant] of [['You have five years of experience in test.', 'I have five years of experience in test.'],
    ['You built a torque rig at Northwind Robotics.', 'I built a torque rig at Northwind Robotics.'],
    ['Your role was Senior Test Engineer.', 'My role was Senior Test Engineer.'], ["You're a test engineer with nine years in robotics.", "I'm a test engineer with nine years in robotics."]])
    assert.equal(sanitizeCandidateAnswer(said).text, meant);
});
