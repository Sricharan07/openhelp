// In an interview the candidate starts talking a second or two after each question, while
// they read the suggested answer. That is when they need it, so their speech must never
// drop or stop the answer to the interviewer's question. Mic speech edges are VAD-backed
// on macOS and RMS-only on Windows; both are exercised.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

const { AutoAnswerController } = await import('../../../../dist-electron/electron/intelligence/autoAnswer/AutoAnswerController.js');

class FakeClock {
  t = 0;
  timers = [];
  now() { return this.t; }
  setTimeout(fn, ms) { const timer = { at: this.t + Math.max(0, ms), fn }; this.timers.push(timer); return timer; }
  clearTimeout(timer) { this.timers = this.timers.filter((x) => x !== timer); }
  advanceTo(t) {
    for (;;) {
      const next = this.timers.filter((x) => x.at <= t).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.timers = this.timers.filter((x) => x !== next);
      this.t = next.at;
      next.fn();
    }
    this.t = t;
  }
}

function meeting(userEdgesVadBacked) {
  const clock = new FakeClock();
  const dispatched = [];
  const cancelled = [];
  const controller = new AutoAnswerController({
    isEnabled: () => true,
    isMeetingActive: () => true,
    meetingGeneration: () => 1,
    engineAccepting: () => true,
    manualAnswerActive: () => false,
    recentTurns: () => [],
    cancelAutomaticAnswer: (reason) => { cancelled.push(reason); return true; },
    dispatch: (question, { onStarted }) => {
      dispatched.push({ text: question.text, at: clock.now() });
      onStarted();
      return new Promise(() => {}); // still streaming
    },
  }, { clock, modelOwnsSemantics: true });
  controller.onMeetingStart();
  const edge = (channel, speaking, atMs) => {
    clock.advanceTo(atMs);
    controller.onSpeechEdge({ channel, speaking, joint: 'none', atMs, msSinceOtherEdge: -1, userEdgesVadBacked });
  };
  const said = (speaker, text, atMs) => {
    clock.advanceTo(atMs);
    controller.ingest({ speaker, text, timestamp: atMs, final: true });
  };
  return { clock, controller, dispatched, cancelled, edge, said };
}

for (const [platform, vadBacked] of [['macOS mic', true], ['Windows mic', false]]) {
  describe(`the candidate talking never costs them the answer (${platform})`, () => {
    test('they start answering before the answer appears', () => {
      const m = meeting(vadBacked);
      m.edge('interviewer', true, 0);
      m.said('interviewer', 'Tell me about a time a design failed in testing.', 2000);
      m.edge('interviewer', false, 2100);
      m.edge('user', true, 2600);
      m.said('user', 'Sure, so when I was building the gripper', 5000);
      m.clock.advanceTo(9000);
      assert.deepEqual(m.dispatched.map((d) => d.text), ['Tell me about a time a design failed in testing.']);
      assert.deepEqual(m.cancelled, []);
    });

    test('they start answering while the answer is appearing', () => {
      const m = meeting(vadBacked);
      m.edge('interviewer', true, 0);
      m.said('interviewer', 'How do you check a part against its drawing?', 2000);
      m.edge('interviewer', false, 2100);
      m.clock.advanceTo(3500);
      assert.equal(m.dispatched.length, 1);
      m.edge('user', true, 3600);
      m.said('user', 'I start with the critical dimensions', 6000);
      m.clock.advanceTo(9000);
      assert.deepEqual(m.cancelled, []);
    });

    test('the answer still waits while the interviewer keeps talking', () => {
      const m = meeting(vadBacked);
      m.edge('interviewer', true, 0);
      m.said('interviewer', 'So we make printheads here.', 2000);
      m.clock.advanceTo(5900);
      assert.equal(m.dispatched.length, 0);
      m.edge('interviewer', false, 6000);
      m.clock.advanceTo(8000);
      assert.equal(m.dispatched.length, 1);
    });
  });
}
