// After a Vite build: npx playwright test src/components/__tests__/ProfileModeNote.spec.mjs
// The profile screen says whether the active mode can use the uploaded resume.
import { expect, test } from '@playwright/test';
import { join } from 'node:path';

const dist = process.env.OPENHELP_TEST_DIST || 'dist';
test.use({ viewport: { width: 1200, height: 730 }, channel: process.env.PLAYWRIGHT_CHANNEL });

async function openProfile(page, os, setup) {
    await page.route('**/*', route => {
        const { origin, pathname } = new URL(route.request().url());
        if (origin !== 'https://openhelp.test') return route.abort();
        if (pathname === '/') return route.fulfill({ path: join(dist, 'index.html') });
        if (pathname.startsWith('/assets/')) return route.fulfill({ path: join(dist, pathname) });
        return route.abort();
    });
    await page.addInitScript(([os, { active, hasProfile = true, profileMode = true, refuse = false }]) => {
        localStorage.setItem('openhelp_seen_modes_onboarding_v5', 'true');
        localStorage.setItem('openhelp_seen_profile_onboarding_v1', 'true');
        const modes = [
            { id: 'g', name: 'General', templateType: 'general' },
            { id: 'copy', name: 'My copy', templateType: 'looking-for-work' },
            { id: 'w', name: 'Looking for work', templateType: 'looking-for-work', isBuiltin: true },
            { id: 't', name: 'Example Corp', templateType: 'technical-interview' },
        ];
        const listeners = new Set();
        const subscribe = () => () => {};
        const list = () => modes.map(mode => ({ ...mode, isActive: mode.id === active }));
        // Main changes the mode by itself after an upload; this is that event.
        window.changeMode = id => {
            active = id;
            for (const callback of listeners) callback({ id, name: null });
        };
        window.electronAPI = {
            platform: os,
            onMeetingsUpdated: subscribe, onKeybindsUpdate: subscribe, onWindowMaximizedChanged: subscribe,
            windowIsMaximized: async () => false,
            getKeybinds: async () => [],
            getCalendarStatus: async () => ({ connected: false }),
            getStoredCredentials: async () => ({ pilotBuild: true, hasOpenHelpKey: true }),
            getThemeMode: async () => ({ resolved: os === 'darwin' ? 'dark' : 'light' }),
            profileGetStatus: async () => ({ hasProfile, profileMode, name: 'Alex Example' }),
            profileGetProfile: async () => hasProfile ? { identity: { name: 'Alex Example' }, hasActiveJD: false } : null,
            onModeChanged: callback => { listeners.add(callback); return () => listeners.delete(callback); },
            modesGetAll: async () => list(),
            modesGetActive: async () => list().find(mode => mode.isActive) ?? null,
            modesSetActive: async id => {
                if (refuse) return { success: false, error: 'no' };
                window.changeMode(id);
                return { success: true };
            },
            modesGetReferenceFileStatus: async () => ({ success: true, statuses: [] }),
            onModeFileIndexStatus: subscribe,
        };
    }, [os, setup]);
    await page.goto('https://openhelp.test/?window=launcher&noorch=1');
    await page.getByRole('button', { name: 'Documents', exact: true }).click();
    await page.getByRole('button', { name: 'Resume and job description', exact: true }).click();
    const panel = page.getByTestId('manager-panel-profile');
    await expect(panel).toBeVisible();
    return { note: panel.getByTestId('profile-mode-note'), turnOn: panel.getByRole('button', { name: 'Turn on Looking for work' }) };
}

for (const os of ['darwin', 'win32']) {
    test(`a resume that General ignores is called out and fixed in one click (${os})`, async ({ page }) => {
        const { note, turnOn } = await openProfile(page, os, { active: 'g' });
        await expect(note).toContainText('General mode is on, so answers do not use these files.');
        await turnOn.click();
        await expect(note).toHaveText('Looking for work mode is on, so answers can use these files.');
        await expect(turnOn).toHaveCount(0);
        expect(await page.evaluate(async () => (await window.electronAPI.modesGetActive()).id)).toBe('w');
    });
}

test('the note follows a mode change made elsewhere', async ({ page }) => {
    const { note, turnOn } = await openProfile(page, 'darwin', { active: null });
    await expect(note).toContainText('No mode is on, so answers do not use these files.');
    await page.evaluate(() => window.changeMode('t'));
    await expect(note).toHaveText('Example Corp mode is on, so answers can use these files.');
    await page.evaluate(() => window.changeMode('g'));
    await expect(turnOn).toBeVisible();
});

test('a refused mode change is reported', async ({ page }) => {
    const { note, turnOn } = await openProfile(page, 'win32', { active: 'g', refuse: true });
    await turnOn.click();
    await expect(note).toContainText('Could not change the mode.');
    await expect(turnOn).toBeEnabled();
});

for (const setup of [{ active: 'w', hasProfile: false }, { active: 'w', profileMode: false }]) {
    test(`nothing is claimed about answers without a resume in use ${JSON.stringify(setup)}`, async ({ page }) => {
        const { note } = await openProfile(page, 'darwin', setup);
        await expect(note).toHaveText('Used only in Looking for work and Technical Interview modes. Other modes never receive them.');
    });
}
