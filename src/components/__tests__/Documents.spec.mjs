// After a Vite build: npx playwright test src/components/__tests__/Documents.spec.mjs
import { expect, test } from '@playwright/test';
import { join } from 'node:path';

const dist = process.env.OPENHELP_TEST_DIST || 'dist';
test.use({ viewport: { width: 1200, height: 730 }, channel: process.env.PLAYWRIGHT_CHANNEL });

for (const platform of ['darwin', 'win32']) {
    test(`launcher opens a working, mode-scoped document picker (${platform})`, async ({ page }) => {
        // Run the real production renderer offline. Only the Electron bridge is simulated.
        await page.route('**/*', route => {
            const { origin, pathname } = new URL(route.request().url());
            if (origin !== 'https://openhelp.test') return route.abort();
            if (pathname === '/') return route.fulfill({ path: join(dist, 'index.html') });
            if (pathname.startsWith('/assets/')) return route.fulfill({ path: join(dist, pathname) });
            return route.abort();
        });
        await page.addInitScript(os => {
            localStorage.setItem('openhelp_seen_modes_onboarding_v5', 'true');
            localStorage.setItem('openhelp_seen_profile_onboarding_v1', 'true');
            const files = { General: [], Seminar: [] };
            let active = null;
            let attempt = 0;
            const subscribe = () => () => {};
            window.electronAPI = {
                platform: os,
                onMeetingsUpdated: subscribe,
                onKeybindsUpdate: subscribe,
                onWindowMaximizedChanged: subscribe,
                windowIsMaximized: async () => false,
                getKeybinds: async () => [],
                getCalendarStatus: async () => ({ connected: false }),
                getStoredCredentials: async () => ({ pilotBuild: true, hasOpenHelpKey: true }),
                getThemeMode: async () => ({ resolved: os === 'darwin' ? 'dark' : 'light' }),
                profileGetStatus: async () => ({ hasProfile: false }),
                onModeChanged: subscribe,
                modesGetAll: async () => Object.keys(files).map(id => ({
                    id, name: id, isActive: id === active, referenceFileCount: files[id].length,
                })),
                modesSetActive: async id => { active = id; return { success: true }; },
                modesGetReferenceFileStatus: async id => ({ success: true, statuses: structuredClone(files[id]) }),
                modesUploadReferenceFile: async id => {
                    attempt++;
                    if (attempt === 1) return { success: false, cancelled: true };
                    if (attempt === 2) return { success: false, error: 'Unsupported document' };
                    files[id].push({ fileId: 'a', fileName: 'Guide.pdf', status: 'indexing', chunkCount: 0 });
                    return { success: true };
                },
                onModeFileIndexStatus: callback => {
                    window.finishIndex = status => {
                        files.General[0].status = status;
                        callback({ modeId: 'General', fileId: 'a', phase: 'done' });
                    };
                    return () => { delete window.finishIndex; };
                },
                modesDeleteReferenceFile: async id => {
                    files.General = files.General.filter(file => file.fileId !== id);
                    return { success: true };
                },
            };
        }, platform);
        await page.goto('https://openhelp.test/?window=launcher&noorch=1');
        const documents = page.getByRole('button', { name: 'Documents', exact: true });
        const dialog = page.getByRole('dialog', { name: 'Modes and documents' });
        const button = name => dialog.getByRole('button', { name, exact: true });
        const upload = button('Upload file');
        const active = dialog.getByRole('switch', { name: 'Active mode' });
        await documents.click();
        await upload.click();
        await expect(upload).toBeEnabled();
        await expect(dialog.getByRole('alert')).toHaveCount(0);
        await upload.click();
        await expect(dialog.getByRole('alert')).toHaveText('Unsupported document');
        await upload.click();
        await expect(dialog.getByText('Indexing', { exact: true })).toBeVisible();
        await expect(dialog.getByRole('alert')).toHaveCount(0);
        await expect(active).not.toBeChecked();
        for (const [status, label] of [
            ['ocr_required', 'Needs searchable text'], ['failed', 'Indexing failed'],
            ['lexical_only', 'Keyword search only'], ['ready', 'Ready'],
        ]) {
            await page.evaluate(state => window.finishIndex(state), status);
            await expect(dialog.getByText(label, { exact: true })).toBeVisible();
        }
        await active.click();
        await expect(active).toBeChecked();
        await button('Seminar').click();
        await expect(dialog.getByText('No documents in this mode')).toBeVisible();
        await expect(dialog.getByText('Guide.pdf')).toHaveCount(0);
        await button('Close').click();
        await expect(dialog).toHaveCount(0);
        await documents.click();
        await expect(active).toBeChecked();
        await button('Remove Guide.pdf').click();
        await button('Cancel').click();
        await button('Remove Guide.pdf').click();
        await button('Remove from mode').click();
        await expect(dialog.getByText('No documents in this mode')).toBeVisible();
        await button('Resume and job description').click();
        await expect(page.getByTestId('manager-panel-profile')).toBeVisible();
    });
}
