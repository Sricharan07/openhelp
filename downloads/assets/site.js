const picker = document.querySelector('#mac');
document.addEventListener('click', event => {
  if (!picker.contains(event.target) || event.target.closest('a')) picker.open = false;
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && picker.open) {
    picker.open = false;
    picker.querySelector('summary').focus();
  }
});
picker.addEventListener('focusout', event => {
  if (event.relatedTarget && !picker.contains(event.relatedTarget)) picker.open = false;
});

// This is a scripted local playback. It never accesses a microphone, camera or model.
const demo = document.querySelector('#demo');
const find = selector => demo.querySelector(selector);
const player = find('.player');
const desktop = find('.desktop');
const overlay = find('.overlay');
const panel = find('.panel-wrap');
const fold = find('.fold');
const toggle = find('.toggle');
const slider = find('input');
const transcript = find('.transcript span');
const answer = find('.reply p');
const copy = find('.copy');
const full = find('.enlarge');
const sessions = demo.querySelectorAll('[data-session]');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const scenes = [
  {
    question: 'How did you know the checkout redesign worked?',
    answer: 'We ran a test for a month. With guest checkout, **18% more people completed their orders.** Repeat purchases held steady, too.',
    more: 'I also checked **repeat purchases**. They held steady, so the gain didn’t come at the expense of returning customers.',
    clarify: 'Do you mean how we **measured the result**, or how we chose which change to test?',
    follow: 'How does your team **measure checkout success** beyond the initial purchase?',
    short: 'Guest checkout increased completed orders by **18% in one month**.'
  },
  {
    question: 'Why did you focus on account creation?',
    answer: 'I watched five people try to buy shoes. **Three stopped at sign-up**, so we moved account creation to the receipt page.',
    more: 'That way, people could **finish the purchase first** and choose whether to save their details afterward.',
    clarify: 'Would you like to hear about the **usability tests** or the design we tried afterward?',
    follow: 'How often do designers on your team **watch customers use the product**?',
    short: 'In testing, **three of five people** stopped at sign-up. We let them check out as guests instead.'
  },
  {
    question: 'Are we still on track to launch on Friday?',
    answer: 'We can **ship desktop on Friday**. Let’s hold mobile until we’ve tested the address field and the payment flow.',
    more: 'We’ll test those fixes on Thursday. **Mobile gets its own release** once both checks pass.',
    clarify: 'Do you mean Friday’s **desktop rollout** or the separate mobile release?',
    follow: 'Can we agree on **who signs off on mobile** once the fixes pass?',
    short: '**Desktop is on track.** Mobile still needs address and payment testing.'
  },
  {
    question: 'Who’s taking care of the mobile fixes?',
    answer: 'Mina’s fixing the address field, and I’m testing payments. We’ll share a build **Thursday at 2 pm.**',
    more: 'I’ll post the build in the release channel with **both test results** so we can make the call together.',
    clarify: 'Are you asking about **fixing the issues** or approving the release?',
    follow: 'Who can **retest checkout on mobile** after Thursday’s build?',
    short: '**Mina owns addresses**, I own payments. We’ll have a test build Thursday at 2 pm.'
  }
];
const calls = [
  {
    name: 'Design interview', speaker: 'Maya Chen',
    recap: 'Three testers got stuck at sign-up. Moving account creation after checkout led to **18% more completed orders**.',
    screen: 'You’re in a **video interview with Maya**. No checkout metrics are visible on screen.'
  },
  {
    name: 'Team sync', speaker: 'Ravi Shah',
    recap: 'Desktop launches Friday. **Mina owns addresses** and Jordan is testing payments. The next build is due Thursday at 2 pm.',
    screen: 'You’re on a **two-person call with Ravi**. No release plan is being shared on screen.'
  }
];
const duration = Number(slider.max);
const turn = duration / scenes.length;
const stamp = seconds => '0:' + String(Math.floor(seconds)).padStart(2,'0');
let position = 0;
let index = -1;
let playing = false;
let interacted = false;
let lastTime = 0;
let frame;
let copyTimer;

function icon(button, name, title) {
  button.querySelector('use').setAttribute('href', '#' + name);
  button.title = title;
  button.setAttribute('aria-label', title);
}

function resizePanel() {
  const maxWidth = desktop.clientWidth - 58;
  const width = overlay.classList.contains('wide') ? 732 : 600;
  const scale = Math.min(1, maxWidth / width, (desktop.clientHeight * .54 - 38) / 377);
  overlay.style.setProperty('--scale', scale);
}
new ResizeObserver(resizePanel).observe(desktop);
resizePanel();

function showPanel(open) {
  overlay.hidden = false;
  fold.setAttribute('aria-expanded', String(open));
  fold.querySelector('span').textContent = open ? 'Hide' : 'Show';
  panel.hidden = !open;
}

function changeScene(next) {
  if (index === next) return;
  index = next;
  const session = Math.floor(index / 2);
  const call = calls[session];
  desktop.classList.toggle('meeting', session === 1);
  find('.call').setAttribute('aria-label', 'Sample video call with ' + call.speaker + ' and Jordan');
  find('.call-head span').textContent = call.name;
  find('.speaker .name span').textContent = call.speaker;
  sessions.forEach((button, i) => button.setAttribute('aria-pressed', String(i === session)));
}

function showReply(text, fraction = 1) {
  const [start, emphasis = '', end = ''] = text.split('**');
  const count = Math.floor((start.length + emphasis.length + end.length) * fraction);
  const match = start + emphasis + end;
  if (answer.textContent !== match.slice(0, count)) {
    const strong = document.createElement('strong');
    strong.textContent = emphasis.slice(0, Math.max(0, count - start.length));
    answer.replaceChildren(start.slice(0, count), strong, end.slice(0, Math.max(0, count - start.length - emphasis.length)));
    clearTimeout(copyTimer);
    icon(copy, 'Copy', 'Copy sample answer');
  }
  copy.hidden = fraction < 1;
}

function update(fullAnswer = false) {
  changeScene(Math.min(scenes.length - 1, Math.floor(position / turn)));
  const scene = scenes[index];
  const time = fullAnswer || motion.matches ? turn : position - index * turn;
  const words = scene.question.split(' ');
  const phrase = words.slice(0, 1 + Math.floor(words.length * time / 2.3)).join(' ');
  if (transcript.textContent !== phrase) transcript.textContent = phrase;
  desktop.classList.toggle('speaking', time < 2.3 && playing);
  find('.answer-panel').classList.toggle('listening', time < 2.3);
  find('.thinking').hidden = time < 2.3 || time >= 2.9;
  showReply(scene.answer, Math.min(1, Math.max(0, (time - 2.9) / 2.1)));
  slider.value = position;
  slider.setAttribute('aria-valuetext', stamp(position) + ' of ' + stamp(duration));
  find('.elapsed').textContent = stamp(position);
}

function setPlayback(on) {
  cancelAnimationFrame(frame);
  playing = on;
  const done = position >= duration;
  toggle.classList.toggle('replay', done);
  icon(toggle, on ? 'Pause' : done ? 'RotateCcw' : 'Play', on ? 'Pause demo' : done ? 'Replay demo' : 'Play demo');
  if (on) {
    lastTime = performance.now();
    frame = requestAnimationFrame(tick);
  } else {
    desktop.classList.remove('speaking');
  }
}

function tick(now) {
  if (!playing) return;
  if (now - lastTime >= 50) {
    position = Math.min(duration, position + (now - lastTime) / 1000);
    lastTime = now;
    update();
  }
  if (position >= duration) setPlayback(false);
  else frame = requestAnimationFrame(tick);
}

function start(at) {
  interacted = true;
  if (at !== undefined) position = at;
  else if (position >= duration) position = 0;
  if (position === 0 || at !== undefined) showPanel(true);
  setPlayback(true);
  update();
}

toggle.addEventListener('click', () => playing ? setPlayback(false) : start());
document.querySelector('.watch').addEventListener('click', () => start(0));
sessions.forEach((button, i) => button.addEventListener('click', () => start(i * turn * 2)));
find('.more').addEventListener('click', () => start(((index + 1) % scenes.length) * turn));
slider.addEventListener('input', () => {
  interacted = true;
  position = Number(slider.value);
  setPlayback(false);
  showPanel(true);
  update();
});
fold.addEventListener('click', () => showPanel(panel.hidden));
find('.stop').addEventListener('click', () => {
  interacted = true;
  position = duration;
  setPlayback(false);
  update();
  overlay.hidden = true;
});
find('.widen').addEventListener('click', event => {
  const wide = overlay.classList.toggle('wide');
  icon(event.currentTarget, wide ? 'Minimize2' : 'Maximize2', wide ? 'Shrink answer panel' : 'Expand answer panel');
  resizePanel();
});
find('.quick').addEventListener('click', event => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  interacted = true;
  const scene = scenes[index], call = calls[Math.floor(index / 2)];
  position = index * turn + 5.2;
  setPlayback(false);
  update(true);
  showReply([scene.answer, scene.more, call.screen, scene.clarify, call.recap, scene.follow, scene.short][button.dataset.action]);
});
copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(answer.textContent);
    icon(copy, 'Check', 'Copied');
    copyTimer = setTimeout(() => icon(copy, 'Copy', 'Copy sample answer'), 1500);
  } catch {
    const range = document.createRange();
    range.selectNodeContents(answer);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
});

function fullIcon() {
  const large = document.fullscreenElement === player || player.classList.contains('expanded');
  icon(full, large ? 'Minimize' : 'Maximize', large ? 'Exit full screen' : 'Full screen');
}
document.addEventListener('fullscreenchange', fullIcon);
full.addEventListener('click', async () => {
  if (document.fullscreenElement === player) return document.exitFullscreen();
  if (!player.classList.contains('expanded') && document.fullscreenEnabled) {
    try { await player.requestFullscreen(); return; } catch { /* use the in-page player */ }
  }
  player.classList.toggle('expanded');
  fullIcon();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && player.classList.contains('expanded')) {
    player.classList.remove('expanded');
    fullIcon();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) setPlayback(false);
});
new IntersectionObserver(([entry]) => {
  if (entry.intersectionRatio > .55 && !interacted && !motion.matches && !document.hidden) start(0);
  if (!entry.isIntersecting && playing) setPlayback(false);
}, { threshold: [0, .55] }).observe(player);
update(true);
