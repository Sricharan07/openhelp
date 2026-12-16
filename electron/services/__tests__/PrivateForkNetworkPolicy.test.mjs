import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = process.cwd();
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

function evaluate(source, dependencies = {}, globals = {}) {
    const module = { exports: {} };
    const compiled = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    }).outputText;
    vm.runInNewContext(compiled, {
        module, exports: module.exports,
        require: name => {
            if (Object.hasOwn(dependencies, name)) return dependencies[name];
            if (['fs', 'path'].includes(name)) return require(name);
            throw new Error('Unexpected dependency: ' + name);
        },
        console: { log() {}, warn() {}, error() {} },
        setTimeout, clearTimeout, process,
        ...globals,
    });
    return module.exports;
}

function blockedNetwork(counter) {
    return {
        fetch: () => { counter.calls++; throw new Error('Network forbidden'); },
        window: new Proxy({}, { get() { throw new Error('Browser tracking forbidden'); } }),
        document: new Proxy({}, { get() { throw new Error('Script loading forbidden'); } }),
    };
}

test('renderer analytics hooks never load scripts, inspect the browser, or send events', () => {
    const counter = { calls: 0 };
    const { analytics, detectProviderType } = evaluate(read('src/lib/analytics/analytics.service.ts'), {}, blockedNetwork(counter));
    for (const name of Object.keys(analytics)) analytics[name]({ model_name: 'gpt-6-luna' });
    assert.equal(counter.calls, 0);
    assert.equal(detectProviderType('ollama:llama'), 'local');
    assert.equal(detectProviderType('gpt-6-luna'), 'cloud');
});

test('legacy review APIs and install counter cannot report identities or data', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'openhelp-private-services-'));
    const counter = { calls: 0 };
    try {
        const dependencies = {
            electron: { app: { getPath: () => temp } },
            './ReviewPromptLogic': { REVIEW_PROMPT_CONSTANTS: { PROMPT_REDISPLAY_DELAY_MS: 1 }, shouldShowPromptLocal: () => ({ eligible: true }) },
        };
        const review = evaluate(read('electron/services/ReviewService.ts'), dependencies, blockedNetwork(counter));
        const service = review.ReviewService.getInstance();
        service.recordSessionStart();
        service.state.session_count = 99;
        assert.equal(service.shouldShowPrompt().eligible, false);
        await service.syncWithBackend('test-key', 'test-hwid');
        await service.reportUsage('test-key', 'test-hwid', 60000);
        await service.reportEvent('test-key', 'test-hwid', { type: 'review' });
        assert.equal((await service.submitReview('test-key', 'test-hwid', { review_text: 'private' })).ok, false);
        assert.equal((await service.updateTestimonial('test-key', 'test-hwid', 'test-review', { name: 'private' })).ok, false);
        assert.equal((await service.getPromptState('test-key', 'test-hwid')).eligible, false);
        assert.equal(await review.getReviewHardwareId(), null);
        assert.equal(review.getReviewApiKey(), null);
        service.beforeQuit();
        const installDependencies = { electron: dependencies.electron, 'node:crypto': require('node:crypto') };
        const install = evaluate(read('electron/services/InstallPingManager.ts'), installDependencies, blockedNetwork(counter));
        await install.sendAnonymousInstallPing();
        assert.equal(counter.calls, 0);
        assert.deepEqual(fs.readdirSync(temp), ['review-state.json']);
        const localId = install.getOrCreateInstallId();
        assert.match(localId, /^[a-f\d-]{36}$/);
        assert.equal(install.getOrCreateInstallId(), localId);
        const reopened = evaluate(read('electron/services/InstallPingManager.ts'), installDependencies, blockedNetwork(counter));
        assert.equal(reopened.getOrCreateInstallId(), localId, 'optional memory scopes must survive a restart');
        await reopened.sendAnonymousInstallPing();
        assert.equal(counter.calls, 0);
        assert.deepEqual(fs.readdirSync(temp).sort(), ['install_id.txt', 'review-state.json']);
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

test('all updater entry points are inert, including manual check and install', async () => {
    const source = read('electron/main.ts');
    const parsed = ts.createSourceFile('main.ts', source, ts.ScriptTarget.Latest, true);
    const names = new Set(['setupAutoUpdater', 'checkForUpdatesManual', 'quitAndInstallUpdate', 'canAutoUpdate', 'checkForUpdates', 'downloadUpdate']);
    const methods = [];
    function visit(node) {
        if (ts.isMethodDeclaration(node) && names.has(node.name.getText(parsed))) methods.push(node);
        ts.forEachChild(node, visit);
    }
    visit(parsed);
    assert.equal(methods.length, names.size);
    const counter = { calls: 0 };
    const events = [];
    for (const method of methods) {
        const name = method.name.getText(parsed);
        const callable = evaluate('module.exports = async function() ' + method.body.getText(parsed), {}, blockedNetwork(counter));
        const result = await callable.call({ broadcast: (name, payload) => events.push({ name, payload }) });
        if (name === 'canAutoUpdate') assert.equal(result, false);
    }
    assert.equal(events.length, 3);
    for (const event of events) {
        assert.equal(event.name, 'update-not-available');
        assert.equal(event.payload.disabled, true);
    }
    assert.equal(counter.calls, 0);
    assert.doesNotMatch(source, /from ["']electron-updater["']|sendAnonymousInstallPing\(|reviewService\.(syncWithBackend|reportUsage)|process\.env\.(POSTHOG_API_KEY|SENTRY_DSN|AXIOM_TOKEN)/);
    assert.equal(JSON.parse(read('package.json')).build.publish, undefined);
});

test('legacy pricing and trial-conversion IPC cannot fetch upstream data', async () => {
    const source = read('electron/ipcHandlers.ts');
    const parsed = ts.createSourceFile('ipc.ts', source, ts.ScriptTarget.Latest, true);
    const channels = new Set(['get-openhelp-pricing', 'trial:start', 'trial:status', 'trial:convert']);
    const callbacks = [];
    function visit(node) {
        if (ts.isCallExpression(node) && node.expression.getText(parsed) === 'safeHandle' && ts.isStringLiteral(node.arguments[0]) && channels.has(node.arguments[0].text)) {
            callbacks.push(node.arguments[1]);
        }
        ts.forEachChild(node, visit);
    }
    visit(parsed);
    assert.equal(callbacks.length, channels.size);
    const counter = { calls: 0 };
    for (const callback of callbacks) {
        const handler = evaluate('module.exports = ' + callback.getText(parsed), {}, blockedNetwork(counter));
        assert.equal((await handler(null, 'pro')).ok, false);
    }
    assert.equal(counter.calls, 0);
    assert.doesNotMatch(source, /https:\/\/api\.openhelp\.invalid\/v1\/(pricing|trial\/)/);
});

test('commercial UI and upstream tracking permissions stay removed', () => {
    const html = read('index.html');
    assert.doesNotMatch(html, /googletagmanager|google-analytics|campaign-sand|fonts\.googleapis|google-site-verification/);
    const app = read('src/App.tsx');
    assert.doesNotMatch(app, /<UpdateBanner|<ReviewPromptHost|<FreeTrialBanner|getTrialStatus/);
    const provider = read('src/components/settings/OpenHelpApiSettings.tsx');
    assert.doesNotMatch(provider, /getOpenHelpPricing|startTrial|openExternal|checkout|FreeTrialModal/);
    const about = read('src/components/AboutSection.tsx');
    assert.doesNotMatch(about, /buymeacoffee|href=|openExternal/);
    assert.match(about, /Apache License 2.0/);
    const { STAGES } = evaluate(read('src/lib/onboarding/stageCatalog.ts'));
    for (const id of ['support', 'review_prompt', 'trial_promo', 'ads']) {
        assert.equal(STAGES.find(stage => stage.id === id).skipWhen({ donationShouldShow: true, isPremium: false }), true);
    }
});

test('selected AI and STT integrations and local storage remain available', () => {
    assert.match(read('electron/audio/ElevenLabsStreamingSTT.ts'), /wss:\/\/api\.elevenlabs\.io\/v1\/speech-to-text\/realtime/);
    assert.match(read('electron/LLMHelper.ts'), /openai/);
    assert.match(read('electron/db/DatabaseManager.ts'), /this\.dbPath = path\.join\(userDataPath, 'openhelp\.db'\)/);
    assert.match(read('src/components/settings/AIProvidersSettings.tsx'), /https:\/\/platform\.openai\.com\/api-keys/);
});
