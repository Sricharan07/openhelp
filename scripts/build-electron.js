#!/usr/bin/env node
/**
 * Fast electron build using esbuild (transpile-only, no type checking).
 * ~10-50x faster than `tsc` for dev builds.
 * Run `npm run typecheck:electron` separately for type safety.
 */

const { build, context } = require('esbuild');

// `--watch` replaces the old `tsc -p electron/tsconfig.json --watch` script. That
// script emitted via tsc, which is incompatible with module:"Preserve" (the
// TS7-legal setting) — and tsc has not been the emitter for dist-electron for a
// long time anyway. Type-checking in watch mode is `tsc --noEmit --watch`.
const WATCH = process.argv.includes('--watch');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const outDir = path.resolve(rootDir, 'dist-electron');
const packageVersion = require(path.join(rootDir, 'package.json')).version;
let gitRevision = 'unknown';
let gitDirty = false;
try {
  gitRevision = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
    cwd: rootDir,
    encoding: 'utf8',
  }).trim() || 'unknown';
  gitDirty = execFileSync('git', ['status', '--porcelain'], {
    cwd: rootDir,
    encoding: 'utf8',
  }).trim().length > 0;
} catch { /* source archive without .git */ }
const buildId = `${packageVersion}+${gitRevision}${gitDirty ? '.dirty' : ''}`;

const entryPoints = [];

// Function to recursively find all .ts files in a directory
const findTs = (dir) => {
  const results = [];
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, f.name);
    if (f.isDirectory()) results.push(...findTs(full));
    else if (f.name.endsWith('.ts') && !f.name.endsWith('.d.ts')) results.push(full);
  }
  return results;
};

const electronDir = path.resolve(rootDir, 'electron');
if (fs.existsSync(electronDir)) {
  entryPoints.push(...findTs(electronDir).map(f => path.relative(rootDir, f)));
}

// Also include premium electron files if they exist
const premiumDir = path.resolve(rootDir, 'premium/electron');
if (fs.existsSync(premiumDir)) {
  entryPoints.push(...findTs(premiumDir).map(f => path.relative(rootDir, f)));
}

const start = Date.now();

const buildOptions = {
  entryPoints,
  bundle: true,           // resolve all static + dynamic imports so postProcessor
                         // is inlined and the path rewrite works (vs bundle:false
                         // which copies files as-is and leaves unresolved relative paths)
  outdir: outDir,
  outbase: rootDir,       // preserve directory structure (electron/main.ts → dist-electron/electron/main.js)
  platform: 'node',
  target: 'node20',
  format: 'cjs',          // Electron loads package.json main as CommonJS in this repo
                          // (package.json has no "type": "module").
  external: [
    'electron',
    'better-sqlite3',
    'keytar',
    'sqlite-vec',
    // sharp loads a platform-specific native `.node` binary at runtime. It is
    // shipped in node_modules by electron-builder and cannot be bundled.
    'sharp',
    '@vectorize-io/hindsight-client',
    // onnxruntime-node ships a compiled `.node` binary. Every other ONNX
    // consumer in this codebase (Whisper, LocalReranker, LocalEmbeddingProvider,
    // IntentClassifier) only reaches it indirectly through @huggingface/transformers'
    // own dynamic loading, which doesn't trip esbuild's bundler. The Nemotron
    // ONNX modules (electron/audio/whisper/nemotron/) are the first place
    // with a direct static `import ... from 'onnxruntime-node'`, and esbuild
    // can't bundle a native binary — it throws "No loader configured for
    // .node files". Externalizing keeps it loadable from node_modules at
    // runtime instead. (onnxruntime-common is a transitive dep of
    // onnxruntime-node but does NOT need to be listed here: once
    // onnxruntime-node itself is external, esbuild never traverses into its
    // internals to see the nested `require('onnxruntime-common')` call —
    // verified empirically by removing it and rebuilding clean, and by
    // confirming no first-party file imports onnxruntime-common directly.)
    'onnxruntime-node',
    // Heavy native ESM modules with `import.meta.url`-dependent init. Keeping
    // them external lets Node's loader give them a real `import.meta.url`,
    // which the bundled version can't (esbuild's CJS target sets
    // `import_meta = {}`). pdfjs-dist's legacy build runs a canvas/DOMMatrix
    // polyfill block at module-init that uses
    // `createRequire(import.meta.url)` to load `@napi-rs/canvas`; the
    // bundled version breaks this and `new DOMMatrix()` then throws
    // "DOMMatrix is not a constructor" at line 15620 (`const SCALE_MATRIX
    // = new DOMMatrix();`). The bundling also breaks pdf-parse@2.x's
    // fake-worker bootstrap (workerSrc resolves to a non-existent
    // dist-electron/electron/pdf.worker.mjs). Externalizing keeps them
    // loadable from node_modules at runtime, where the real polyfill chain
    // works and our pinPdfjsWorkerSrcOnce() helper can resolve the real
    // worker file.
    'pdfjs-dist',
    'pdf-parse',
    'mammoth',
  ],
  // Several optional dependencies publish dangling or cloud-placeholder map
  // files. Let local debugging opt in instead of making every launch wait for
  // esbuild to hydrate source maps that Electron does not need at runtime.
  sourcemap: process.env.OPENHELP_BUILD_SOURCEMAP === '1',
  jsx: 'automatic',
  loader: {
    '.ts': 'ts',
    '.js': 'js',
  },
  define: {
    __OPENHELP_BUILD_ID__: JSON.stringify(buildId),
    __OPENHELP_PILOT__: JSON.stringify(process.env.OPENHELP_PILOT === '1'),
  },
  logLevel: 'warning',
};

const onFailure = (err) => {
  console.error('[build-electron] Build failed:', err.message);
  process.exit(1);
};

// Non-JS assets esbuild does not know about. These must be copied on EVERY
// build path — a one-off copy in the non-watch branch left `npm run watch`
// (after a clean) with a dist-electron that has no .proto, so NVIDIA speech
// died at runtime with an ENOENT pointing at the missing file rather than at
// the build.
const ASSETS = [
  { from: 'electron/audio/riva_asr.proto', to: 'electron/audio/riva_asr.proto' },
];

const copyAssets = () => {
  for (const asset of ASSETS) {
    const src = path.resolve(rootDir, asset.from);
    const dest = path.resolve(outDir, asset.to);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
};

if (WATCH) {
  context(buildOptions).then(async (ctx) => {
    await ctx.watch();
    copyAssets();
    // Deliberately no timing here: ctx.watch() returns once the watcher is armed,
    // and esbuild runs the first build asynchronously after that — printing an
    // elapsed time would report context setup, not a completed build.
    console.log('[build-electron] watching for changes...');
  }).catch(onFailure);
} else {
  build(buildOptions).then(() => {
    copyAssets();
    console.log(`[build-electron] ${buildId} done in ${Date.now() - start}ms`);
  }).catch(onFailure);
}
