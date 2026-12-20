(() => {
  const print = document.querySelector('.print');
  const shell = print.querySelector('.mechanism');
  const motion = print.querySelector('.motion');
  const canvas = print.querySelector('canvas');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  if (location.protocol === 'file:') return;

  const atlas = new Image();
  const target = canvas.getContext('2d', { willReadFrequently: true });
  const sheet = document.createElement('canvas');
  const reader = sheet.getContext('2d', { willReadFrequently: true });
  const paper = document.createElement('canvas');
  const writer = paper.getContext('2d');
  if (!target || !reader || !writer) return;

  const columns = 8, frames = 48;
  const clamp = n => Math.min(1, Math.max(0, n));
  const ease = value => {
    const t = clamp(value);
    return t * t * (3 - 2 * t);
  };

  // Cache a 5x5 halftone stamp for each brightness in the grayscale atlas.
  // The grid stays stationary while the two hemispheres separate.
  const stamps = new Uint8ClampedArray(256 * 25 * 4);
  for (let k = 0; k < 256; k++) {
    const ink = k / 255;
    if (ink < .033) continue;
    const radius = 5 * (.078 + .521 * ink ** .91 + .14 * ink ** 8);
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        const i = (k * 25 + y * 5 + x) * 4;
        stamps[i] = 39 - 22 * ink;
        stamps[i + 1] = 124 - 88 * ink;
        stamps[i + 2] = 255 - 63 * ink * ink;
        stamps[i + 3] = 255 * clamp(.5 + radius - Math.hypot(x - 2, y - 2));
      }
    }
  }
  const swatches = new Uint32Array(stamps.buffer);
  let frame, pixels, previous = -1;

  function draw(position) {
    const n = Math.round((frames - 1) * position);
    if (previous === n || !frame) return;
    const cell = atlas.naturalWidth / columns;
    const dots = sheet.width;
    reader.drawImage(atlas, n % columns * cell, Math.floor(n / columns) * cell, cell, cell, 0, 0, dots, dots);
    const luminance = reader.getImageData(0, 0, dots, dots).data;
    for (let y = 0; y < dots; y++) {
      for (let x = 0; x < dots; x++) {
        let src = (255 - luminance[(y * dots + x) * 4]) * 25;
        let dest = (y * frame.width + x) * 5;
        for (let row = 0; row < 5; row++, dest += frame.width) {
          for (let j = 0; j < 5; j++) pixels[dest + j] = swatches[src++];
        }
      }
    }
    writer.putImageData(frame, 0, 0);
    target.clearRect(0, 0, canvas.width, canvas.height);
    target.drawImage(paper, 0, 0, canvas.width, canvas.height);
    previous = n;
    print.classList.add('printed');
  }

  let playing = !reduce.matches;
  let pose = playing ? 0 : 1;
  let elapsed = 0, last = 0, request = 0;
  let visible = false;
  let hover = null;
  let held = null;
  let holdUntil = 0;

  function resize() {
    // Filter to physical pixels before compositing to avoid moire on phones.
    const cell = atlas.naturalWidth / columns;
    const size = Math.min(cell * 5, Math.round(shell.getBoundingClientRect().width * devicePixelRatio));
    if (!size || frame && canvas.width === size) return;
    canvas.width = canvas.height = size;
    target.imageSmoothingQuality = 'high';
    sheet.width = sheet.height = Math.max(114, Math.min(cell, Math.round(size / 2.55)));
    paper.width = paper.height = sheet.width * 5;
    frame = writer.createImageData(paper.width, paper.height);
    pixels = new Uint32Array(frame.data.buffer);
    previous = -1;
    draw(pose);
  }

  function wake() {
    if (!request && visible && playing && !document.hidden) request = requestAnimationFrame(tick);
  }
  function tick(now) {
    request = 0;
    if (!visible || document.hidden || !playing) return;
    const dt = last ? Math.min(.08, (now - last) / 1000) : 0;
    last = now;
    elapsed += dt;
    const t = elapsed % 8.8;
    const automatic = ease((t - .32) / 1.62) - ease((t - 6.14) / 1.54);
    const next = elapsed < holdUntil ? held : hover ?? automatic;
    pose += (next - pose) * (1 - Math.exp(-dt * 11));
    draw(pose);
    wake();
  }

  function setMotion(on) {
    playing = on;
    last = holdUntil = 0;
    hover = null;
    const label = on ? 'Pause animation' : 'Play animation';
    motion.title = label;
    motion.setAttribute('aria-label', label);
    motion.querySelector('use').setAttribute('href', on ? '#Pause' : '#Play');
    wake();
  }

  atlas.onload = () => {
    resize();
    new ResizeObserver(resize).observe(shell);
    shell.disabled = false;
    motion.hidden = false;
    setMotion(playing);
    new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      last = 0;
      wake();
    }).observe(print);
  };
  atlas.src = canvas.dataset.poses;
  document.addEventListener('visibilitychange', () => { last = 0; wake(); });
  reduce.addEventListener('change', () => {
    setMotion(!reduce.matches);
    if (reduce.matches) {
      pose = 1;
      draw(pose);
    }
  });

  motion.addEventListener('click', () => setMotion(!playing));
  shell.addEventListener('pointermove', event => {
    if (!playing) return;
    const bounds = shell.getBoundingClientRect();
    hover = ease(((event.clientX - bounds.left) / bounds.width - .12) / .68);
    holdUntil = 0;
  });
  shell.addEventListener('pointerleave', () => { hover = null; });
  shell.addEventListener('pointercancel', () => { hover = null; });
  shell.addEventListener('click', () => {
    held = pose < .5 ? 1 : 0;
    hover = null;
    holdUntil = elapsed + 4;
    if (!playing) {
      pose = held;
      draw(pose);
    }
  });
})();
