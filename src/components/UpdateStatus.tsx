import React, { useEffect, useState } from 'react';
import { DownloadCloud, RefreshCw } from 'lucide-react';
import { useT } from '../i18n';
import type { UpdateState } from '../types/electron';

const DOWNLOADS = 'https://github.com/Sricharan07/openhelp/releases/latest';

// Updates install by themselves when the app quits (electron/update/updates.ts).
function useUpdate(): UpdateState | null {
    const [update, setUpdate] = useState<UpdateState | null>(null);
    useEffect(() => {
        void window.electronAPI?.updateState?.().then(setUpdate).catch(() => { /* shown once known */ });
        return window.electronAPI?.onUpdateState?.(setUpdate);
    }, []);
    return update;
}

/** Home screen: only when there is something to do. Closing the window keeps the app running. */
export function UpdateNotice({ onOpenAbout }: { onOpenAbout: () => void }) {
    const t = useT();
    const update = useUpdate();
    const ready = update?.status === 'ready';
    if (!ready && !(update?.status === 'off' && update.reason === 'move')) return null;
    return (
        <button
            onClick={ready ? () => void window.electronAPI.updateInstall() : onOpenAbout}
            className="flex shrink-0 items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-500 transition-colors hover:bg-emerald-500/20"
        >
            {ready ? <RefreshCw size={12} /> : <DownloadCloud size={12} />}
            {ready ? t('Restart to update') : t('Updates are off')}
        </button>
    );
}

/** Settings > About. */
export function UpdateStatus() {
    const t = useT();
    const update = useUpdate();
    const [version, setVersion] = useState('');
    useEffect(() => { void window.electronAPI?.appVersion?.().then(setVersion).catch(() => { /* name only */ }); }, []);

    const text = (): string => {
        switch (update?.status) {
            case 'checking': return t('Checking for updates...');
            case 'waiting': return `${t('A new version downloads after this session:')} ${update.version}`;
            case 'downloading': return `${t('Downloading')} ${update.version} (${Math.round(update.percent)}%)`;
            case 'ready': return `${update.version} ${t('is ready. It installs when you quit or restart.')}`;
            case 'installing': return t('Installing...');
            case 'failed': return t('Could not check for updates. OpenHelp tries again every hour.');
            case 'off': return update.reason === 'move'
                ? t('Move OpenHelp to the Applications folder and open it from there to get updates.')
                : update.reason === 'development' ? t('This is a development copy.')
                : t('This copy cannot update itself. Download the latest version to get updates.');
            default: return t('You have the latest version. New versions install by themselves.');
        }
    };
    const idle = !update || update.status === 'current' || update.status === 'failed';
    const download = update?.status === 'off' && !['move', 'development'].includes(update.reason);
    const action = update?.status === 'ready' ? { label: t('Restart to update'), run: () => window.electronAPI.updateInstall() }
        : download ? { label: t('Download'), run: () => window.electronAPI.openExternal(DOWNLOADS) }
        : idle ? { label: t('Check for updates'), run: () => window.electronAPI.updateCheck() }
        : null;

    return (
        <section aria-label={t('Updates')} className="flex items-center justify-between gap-4 rounded-xl border border-border-subtle bg-bg-item-surface p-4">
            <div>
                <h4 className="text-sm font-medium text-text-primary">OpenHelp {version}</h4>
                <p role="status" className="mt-1 text-xs text-text-secondary">{text()}</p>
            </div>
            {action && (
                <button onClick={() => void action.run()} className="shrink-0 rounded-md border border-border-muted px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-elevated">
                    {action.label}
                </button>
            )}
        </section>
    );
}
