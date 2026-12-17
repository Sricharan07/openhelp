import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { openHelpOrigin, openHelpTranscriptionUrl, DISABLED_ORIGIN, verifyPilotInvite, PILOT_ORIGIN } from '../openHelpEndpoint.ts';
import { resolveUndetectableMode } from '../toggleStateReducer.ts';

test('Undetectable defaults on for Mac and Windows without overriding a saved choice', () => {
    for (const platform of ['darwin', 'win32', 'linux']) {
        assert.equal(resolveUndetectableMode(undefined, platform), platform !== 'linux', platform);
        assert.equal(resolveUndetectableMode(false, platform), false, platform);
        assert.equal(resolveUndetectableMode(true, platform), true, platform);
    }
});

test('pilot invite activation validates before storing and does not follow redirects', async () => {
    const invite = 'openhelp_sk_' + 'a'.repeat(43);
    assert.match(await verifyPilotInvite('bad', async () => assert.fail('unexpected request')), /invalid/);
    assert.equal(await verifyPilotInvite(invite, async (url, options) => {
        assert.equal(url, PILOT_ORIGIN + '/v1/pro/verify');
        assert.equal(options.redirect, 'error');
        assert.equal(options.headers.Authorization, 'Bearer ' + invite);
        return Response.json({ ok: true, has_pro: true });
    }), null);
    assert.match(await verifyPilotInvite(invite, async () => new Response(null, { status: 401 })), /revoked/);
    assert.match(await verifyPilotInvite(invite, async () => Response.json({ ok: true })), /invalid/);
    assert.match(await verifyPilotInvite(invite, async () => { throw Error('offline'); }), /connection/);
});

const read = file => readFileSync(new URL('../../../' + file, import.meta.url), 'utf8');
const json = file => JSON.parse(read(file));

test('the packaged app, development profile and lockfile agree on the OpenHelp identity', () => {
    const pkg = json('package.json');
    const lock = json('package-lock.json').packages[''];
    assert.equal(pkg.name, 'openhelp');
    assert.equal(pkg.productName, 'OpenHelp');
    assert.equal(pkg.build.productName, pkg.productName);
    assert.equal(pkg.build.appId, 'io.github.sricharan07.openhelp');
    assert.equal(pkg.license, 'Apache-2.0');
    for (const field of ['name', 'version', 'license']) assert.equal(lock[field], pkg[field]);
    assert.match(read('index.html'), /<title>OpenHelp<\/title>/);
});

test('the desktop pairing pin matches the public key of the packaged companion', () => {
    const manifest = json('openhelp-browser/src/manifest.json');
    const id = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex')
        .slice(0, 32).replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
    assert.ok(read('electron/services/PhoneMirrorService.ts').includes(`const DEV_EXTENSION_ID = '${id}'`));
});

test('managed services require an explicit HTTPS or loopback origin', t => {
    const prev = process.env.OPENHELP_API_URL;
    t.after(() => {
        if (prev === undefined) delete process.env.OPENHELP_API_URL;
        else process.env.OPENHELP_API_URL = prev;
    });
    delete process.env.OPENHELP_API_URL;
    assert.equal(openHelpOrigin(), 'https://api.openhelp.invalid');
    for (const value of ['invalid', 'http://example.org', 'https://user:pass@example.org', 'https://example.org/path']) {
        process.env.OPENHELP_API_URL = value;
        assert.equal(openHelpOrigin(), DISABLED_ORIGIN);
    }
    process.env.OPENHELP_API_URL = 'https://example.org/';
    assert.equal(openHelpTranscriptionUrl(), 'wss://example.org/v1/transcribe');
    process.env.OPENHELP_API_URL = 'http://localhost:3000';
    assert.equal(openHelpTranscriptionUrl(), 'ws://localhost:3000/v1/transcribe');
});
