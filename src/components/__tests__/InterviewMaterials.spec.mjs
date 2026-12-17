// After a Vite build: npx playwright test src/components/__tests__/InterviewMaterials.spec.mjs
// The home screen asks for what an interview needs, clears it for the next one, and says when
// a new version is ready. Runs the real production renderer; only the Electron bridge is faked.
import { expect, test } from '@playwright/test';
import { join } from 'node:path';

const dist = process.env.OPENHELP_TEST_DIST || 'dist';
test.use({ viewport: { width: 1200, height: 800 }, channel: process.env.PLAYWRIGHT_CHANNEL });

async function open(page, os, setup = {}) {
    await page.route('**/*', route => {
        const { origin, pathname } = new URL(route.request().url());
        if (origin !== 'https://openhelp.test') return route.abort();
        if (pathname === '/') return route.fulfill({ path: join(dist, 'index.html') });
        if (pathname.startsWith('/assets/')) return route.fulfill({ path: join(dist, pathname) });
        return route.abort();
    });
    await page.addInitScript(([os, { resume = null, job = null, documents = [], inMeeting = false, update = { status: 'current' } }]) => {
        localStorage.setItem('openhelp_seen_modes_onboarding_v5', 'true');
        localStorage.setItem('openhelp_seen_profile_onboarding_v1', 'true');
        const subscribe = () => () => {};
        const has = { modeId: 'w', resume, job, documents, reading: { resume: false, job: false } };
        let changed = () => {};
        let updated = () => {};
        window.calls = [];
        window.picks = [];       // what the next file dialogs return
        window.uploads = [];     // what the next uploads return
        window.setUpdate = state => { update = state; updated(state); };
        const upload = (slot, name) => async () => {
            window.calls.push('upload ' + slot);
            const result = window.uploads.shift() ?? { success: true };
            if (result.success) has[slot] = name;
            changed();
            return result;
        };
        window.electronAPI = {
            platform: os,
            onMeetingsUpdated: subscribe, onKeybindsUpdate: subscribe, onWindowMaximizedChanged: subscribe,
            onModeChanged: subscribe, onModeFileIndexStatus: subscribe,
            windowIsMaximized: async () => false,
            getKeybinds: async () => [],
            getCalendarStatus: async () => ({ connected: false }),
            getStoredCredentials: async () => ({ pilotBuild: true, hasOpenHelpKey: true }),
            getThemeMode: async () => ({ resolved: os === 'darwin' ? 'dark' : 'light' }),
            getMeetingActive: async () => inMeeting,
            profileGetStatus: async () => ({ hasProfile: false }),
            interviewMaterials: async () => structuredClone(has),
            onInterviewMaterialsChanged: callback => { changed = callback; return subscribe(); },
            profileSelectFile: async () => window.picks.shift() ?? { success: true, filePath: '/a file' },
            profileUploadResume: upload('resume', 'Priya Shah'),
            profileUploadJD: upload('job', 'QA Engineer, Acme'),
            modesUploadReferenceFile: async id => {
                window.calls.push('document in ' + id);
                has.documents.push({ id: 'n', fileName: 'Notes.md' });
                changed();
                return { success: true };
            },
            interviewNext: async options => {
                window.calls.push('next ' + JSON.stringify(options));
                Object.assign(has, { job: null, documents: [] }, options.keepResume ? {} : { resume: null });
                changed();
                return { success: true };
            },
            appVersion: async () => '9.8.7',
            updateState: async () => update,
            onUpdateState: callback => { updated = callback; return subscribe(); },
            updateCheck: async () => { window.calls.push('check'); },
            updateInstall: async () => { window.calls.push('install'); },
        };
    }, [os, setup]);
    await page.goto('https://openhelp.test/?window=launcher&noorch=1');
    return page.getByRole('region', { name: 'Interview materials' });
}
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const calls = page => page.evaluate(() => window.calls);
const both = [{ id: 'a', fileName: 'Notes.md' }, { id: 'b', fileName: 'Stories.md' }];

for (const os of ['darwin', 'win32']) {
    test.describe(os, () => {
        test('asks for materials when there are none, and adds them from the card', async ({ page }) => {
            const card = await open(page, os);
            await expect(card).toContainText('Add your résumé and the job description');
            await expect(button(card, 'Next interview')).toHaveCount(0);

            await page.evaluate(() => window.picks.push({ cancelled: true }));
            await button(card, 'Add résumé').click();
            await expect(button(card, 'Add résumé')).toBeEnabled();
            await expect(card.getByRole('alert')).toHaveCount(0);

            await page.evaluate(() => window.uploads.push({ success: false, error: 'Could not read this file.' }));
            await button(card, 'Add résumé').click();
            await expect(card.getByRole('alert')).toHaveText('Could not read this file.');

            await button(card, 'Add résumé').click();
            await expect(card).toContainText('Priya Shah');
            await expect(card.getByRole('alert')).toHaveCount(0);
            await button(card, 'Add job description').click();
            await expect(card).toContainText('QA Engineer, Acme');
            await button(card, 'Add notes').click();
            await expect(card).toContainText('Notes.md');
            await expect(card).not.toContainText('Add your résumé and the job description');
            expect(await calls(page)).toEqual(['upload resume', 'upload resume', 'upload job', 'document in w']);
        });

        test('clears the last interview after a confirmation, and keeps the résumé by default', async ({ page }) => {
            const card = await open(page, os, { resume: 'Priya Shah', job: 'QA Engineer, Acme', documents: both });
            await button(card, 'Next interview').click();
            await expect(card).toContainText('QA Engineer, Acme');
            await expect(card).toContainText('2 documents');
            await button(card, 'Cancel').click();
            expect(await calls(page)).toEqual([]);

            await button(card, 'Next interview').click();
            await expect(card.getByRole('checkbox', { name: 'Keep my résumé' })).toBeChecked();
            await button(card, 'Remove').click();
            await expect(button(card, 'Add job description')).toBeVisible();
            await expect(card).toContainText('Priya Shah');
            expect(await calls(page)).toEqual(['next {"keepResume":true}']);
        });

        test('also removes the résumé when asked', async ({ page }) => {
            const card = await open(page, os, { resume: 'Priya Shah', job: 'QA Engineer, Acme' });
            await button(card, 'Next interview').click();
            await card.getByRole('checkbox', { name: 'Keep my résumé' }).uncheck();
            await button(card, 'Remove').click();
            await expect(button(card, 'Add résumé')).toBeVisible();
            expect(await calls(page)).toEqual(['next {"keepResume":false}']);
        });

        test('cannot clear anything during a session', async ({ page }) => {
            const card = await open(page, os, { job: 'QA Engineer, Acme', inMeeting: true });
            await expect(button(card, 'Next interview')).toBeDisabled();
        });

        test('says when a new version is ready, and restarts into it', async ({ page }) => {
            await open(page, os);
            const ready = page.getByRole('button', { name: /Restart to update/ });
            await expect(page.getByText('Documents', { exact: true })).toBeVisible();
            await expect(ready).toHaveCount(0);
            await page.evaluate(() => window.setUpdate({ status: 'ready', version: '9.9.0' }));
            await ready.click();
            expect(await calls(page)).toEqual(['install']);
        });

        test('About shows the version and checks for a new one', async ({ page }) => {
            await open(page, os);
            await page.getByTitle('Settings').click();
            await page.getByRole('button', { name: 'About', exact: true }).click();
            const updates = page.getByRole('region', { name: 'Updates' });
            await expect(updates).toContainText('OpenHelp 9.8.7');
            await expect(updates).toContainText('You have the latest version');
            await button(updates, 'Check for updates').click();
            await page.evaluate(() => window.setUpdate({ status: 'downloading', version: '9.9.0', percent: 41 }));
            await expect(updates).toContainText('Downloading 9.9.0 (41%)');
            await page.evaluate(() => window.setUpdate({ status: 'off', reason: 'move' }));
            await expect(updates).toContainText('Move OpenHelp to the Applications folder');
            expect(await calls(page)).toEqual(['check']);
        });
    });
}
