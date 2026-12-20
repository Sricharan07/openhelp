// Run on macOS with node scripts/generate-icons.mjs after changing the shared mark.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Data } from 'resedit';
import sharp from 'sharp';

const root = fileURLToPath(new URL('../', import.meta.url));
const mark = await readFile(resolve(root, 'downloads/assets/mark.svg'), 'utf8');

async function save(bytes, ...paths) {
  for (const path of paths) {
    const file = resolve(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
}

// The menu bar and the compact overlay both tint the bare glyph at runtime.
function glyph(color, size) {
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"
    viewBox="0 0 100 100" color="${color}">${mark}</svg>`));
}

await save(await glyph('black', 44).png().toBuffer(),
  'assets/iconTemplate.png', 'src/components/iconTemplate.png');
await save(await glyph('white', 128).webp({ lossless: true }).toBuffer(), 'src/assets/logo.webp');

const tile = sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">
  <defs>
    <linearGradient id="blue" x1=".35" y1="0" x2=".61" y2="1">
      <stop stop-color="#48aaff"/>
      <stop offset=".48" stop-color="#1764ff"/>
      <stop offset="1" stop-color="#1733dc"/>
    </linearGradient>
    <linearGradient id="rim" x2="0" y2="1">
      <stop stop-color="#bdeaff"/>
      <stop offset=".3" stop-color="#2584ff"/>
      <stop offset="1" stop-color="#1028ac"/>
    </linearGradient>
  </defs>
  <rect x="12" y="12" width="1000" height="1000" rx="245" fill="url(#blue)" stroke="url(#rim)" stroke-width="16"/>
  <g transform="translate(148 162) scale(7.28)" color="#1133cb" opacity=".35">${mark}</g>
  <g transform="translate(148 148) scale(7.28)" color="white">${mark}</g>
</svg>`));

const windows = new Data.IconFile();
for (const n of [16, 32, 64, 128, 256, 512, 1024]) {
  const file = `icon_${n}x${n}.png`;
  const paths = ['assets/icons/png/' + file];
  if (n <= 128) paths.push('openhelp-browser/icons/' + file);
  if (n === 128) paths.push('downloads/assets/' + file);
  if (n === 512) paths.push('assets/icon-512.png', 'assets/icon.png', 'src/components/icon.png');
  const png = await tile.clone().resize(n).png().toBuffer();
  if (n <= 256) windows.icons.push({ data: Data.RawIconItem.from(png, n, n, 32) });
  await save(png, ...paths);
}
await save(Buffer.from(windows.generate()), 'assets/icons/win/icon.ico');

// Leave transparent margins around the macOS tile, unlike the in-app glyph.
const temp = await mkdtemp(resolve(tmpdir(), 'openhelp-icons-'));
try {
  const set = resolve(temp, 'OpenHelp.iconset');
  await mkdir(set);
  for (const n of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const size = n * scale;
      const pad = Math.round(size * 0.096);
      const file = `icon_${n}x${n}${scale === 2 ? '@2x' : ''}.png`;
      await tile.clone().resize(size - 2 * pad).extend({
        top: pad, bottom: pad, left: pad, right: pad, background: 'transparent',
      }).png().toFile(resolve(set, file));
    }
  }
  const icns = resolve(temp, 'OpenHelp.icns');
  execFileSync('iconutil', ['-c', 'icns', '-o', icns, set]);
  await save(await readFile(icns), 'assets/icons/mac/icon.icns', 'assets/openhelp.icns', 'assets/icon.icns');
} finally {
  await rm(temp, { recursive: true, force: true });
}
