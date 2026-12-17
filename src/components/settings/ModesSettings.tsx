import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Check, ChevronRight, Files, FileText, Loader2, Trash2, Upload, UserSearch, X } from 'lucide-react';
import { useT } from '../../i18n';
import { SettingsToggle } from './SettingsToggle';

const modesKey = ['document-modes'];
const filesKey = (id?: string) => ['mode-document-status', id];
const fileStatus: Record<string, string> = {
    pending: 'Pending',
    indexing: 'Indexing',
    ready: 'Ready',
    lexical_only: 'Keyword search only',
    ocr_required: 'Needs searchable text',
    failed: 'Indexing failed',
};

interface Props {
    onClose: () => void;
    onOpenProfile: () => void;
}

export default function ModesSettings({ onClose, onOpenProfile }: Props) {
    const t = useT();
    const client = useQueryClient();
    const [selectedId, setSelectedId] = useState<string>();
    const [removing, setRemoving] = useState<string>();
    const [busy, setBusy] = useState<'upload' | 'remove' | 'activate'>();
    const [error, setError] = useState<string>();
    const modes = useQuery({
        queryKey: modesKey,
        queryFn: () => window.electronAPI.modesGetAll(),
        retry: false,
        gcTime: 0,
    });
    // Browsing another mode must never silently change a live meeting's sources.
    const mode = modes.data?.find(m => m.id === selectedId)
        ?? modes.data?.find(m => m.isActive)
        ?? modes.data?.[0];
    const files = useQuery({
        queryKey: filesKey(mode?.id),
        enabled: !!mode,
        queryFn: async () => {
            const result = await window.electronAPI.modesGetReferenceFileStatus(mode!.id);
            if (!result.success || !result.statuses) throw new Error('Document status unavailable');
            return result.statuses;
        },
        retry: false,
        gcTime: 0,
        // Prewarming on activation can also index files without an upload event.
        refetchInterval: query => query.state.data?.some(f => f.status === 'indexing' || f.status === 'pending')
            ? 3000 : false,
    });

    useEffect(() => {
        const offMode = window.electronAPI.onModeChanged(() => {
            void client.invalidateQueries({ queryKey: modesKey });
        });
        const offFile = window.electronAPI.onModeFileIndexStatus(({ modeId }) => {
            // "done" means indexing stopped, not necessarily that it succeeded.
            void client.invalidateQueries({ queryKey: filesKey(modeId) });
        });
        return () => { offMode(); offFile(); };
    }, [client]);

    async function run(action: 'upload' | 'remove' | 'activate') {
        if (!mode || busy) return;
        setSelectedId(mode.id);
        setBusy(action);
        setError(undefined);
        setRemoving(undefined);
        try {
            if (action === 'upload') {
                const result = await window.electronAPI.modesUploadReferenceFile(mode.id);
                if (result.cancelled) return;
                if (!result.success) {
                    setError(result.error || t('Could not upload this file.'));
                    return;
                }
            } else if (action === 'remove') {
                if (!removing) return;
                const result = await window.electronAPI.modesDeleteReferenceFile(removing);
                if (!result.success) {
                    setError(t('Could not remove this file.'));
                    return;
                }
            } else {
                const result = await window.electronAPI.modesSetActive(mode.isActive ? null : mode.id);
                if (!result.success) {
                    setError(t('Could not change the active mode.'));
                    return;
                }
            }
            await Promise.all([
                client.invalidateQueries({ queryKey: modesKey }),
                client.invalidateQueries({ queryKey: filesKey(mode.id) }),
            ]);
        } catch {
            setError(t('Could not update documents. Please try again.'));
        } finally {
            setBusy(undefined);
        }
    }

    return (
        <div className="no-drag flex h-full flex-col text-sm text-text-primary">
            <header className="flex shrink-0 items-center gap-2.5 border-b border-border-muted px-5 py-3">
                <Files size={18} />
                <h2 className="flex-1 font-semibold">{t('Modes and documents')}</h2>
                <button onClick={onOpenProfile} className="flex items-center gap-2 text-xs text-text-secondary hover:text-text-primary">
                    <UserSearch size={15} /> {t('Resume and job description')} <ChevronRight size={14} />
                </button>
                <button onClick={onClose} aria-label={t('Close')} title={t('Close')}
                    className="ml-2 rounded-md p-1.5 text-text-secondary hover:bg-bg-secondary hover:text-text-primary">
                    <X size={17} />
                </button>
            </header>
            {modes.isPending ? (
                <p role="status" className="m-auto text-text-secondary">{t('Loading modes...')}</p>
            ) : modes.isError || !mode ? (
                <p role="alert" className="m-auto text-text-secondary">
                    {t('Could not load modes.')} <button className="underline" onClick={() => modes.refetch()}>{t('Retry')}</button>
                </p>
            ) : (
                <div className="flex min-h-0 flex-1">
                    <nav aria-label={t('Modes')} className="w-[27%] shrink-0 overflow-y-auto border-r border-border-muted bg-bg-secondary p-3">
                        <h3 className="px-2 py-2 text-xs font-medium text-text-secondary">{t('Modes')}</h3>
                        {modes.data.map(m => (
                            <button key={m.id} aria-pressed={mode.id === m.id} disabled={!!busy} title={m.name}
                                onClick={() => { setSelectedId(m.id); setError(undefined); setRemoving(undefined); }}
                                className={`mb-1 flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-[13px] hover:bg-bg-elevated ${mode.id === m.id ? 'bg-bg-elevated font-semibold shadow-sm' : 'text-text-secondary'}`}>
                                <span className="flex-1 truncate">{m.name}</span>
                                {!!m.referenceFileCount && <span className="text-xs font-normal tabular-nums text-text-secondary">{m.referenceFileCount}</span>}
                                {m.isActive && <Check size={15} aria-label={t('Active')} className="text-accent-primary" />}
                            </button>
                        ))}
                    </nav>
                    <section className="flex min-w-0 flex-1 flex-col overflow-y-auto p-6">
                        <div className="flex items-center justify-between gap-3">
                            <h3 className="truncate text-lg font-semibold" title={mode.name}>{mode.name}</h3>
                            <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium">
                                {mode.isActive ? t('Active') : t('Activate mode')}
                                <SettingsToggle label={t('Active mode')} checked={mode.isActive}
                                    disabled={!!busy} onChange={() => run('activate')} />
                            </label>
                        </div>
                        <div className="mt-6 flex items-center justify-between gap-3 border-b border-border-muted pb-4">
                            <div>
                                <h4 className="font-medium">{t('Reference documents')}</h4>
                                <p className="mt-1 text-xs text-text-secondary">{t('PDF, DOCX, TXT, Markdown and more. Up to 50 MB.')}</p>
                            </div>
                            <button disabled={!!busy || files.isPending} onClick={() => run('upload')}
                                className="flex shrink-0 items-center gap-2 rounded-md bg-text-primary px-3 py-2 text-[13px] font-medium text-bg-primary hover:opacity-90 disabled:opacity-50">
                                {busy === 'upload' ? <Loader2 size={15} className="animate-spin" /> : <Upload size={15} />}
                                {busy === 'upload' ? t('Uploading...') : t('Upload file')}
                            </button>
                        </div>
                        {error && <p role="alert" className="mt-3 flex items-center gap-2 text-xs"><AlertCircle size={16} className="shrink-0 text-red-500" />{error}</p>}
                        {files.isError ? (
                            <p role="alert" className="m-auto py-6 text-text-secondary">
                                {t('Could not load documents.')} <button className="underline" onClick={() => files.refetch()}>{t('Retry')}</button>
                            </p>
                        ) : files.isPending ? (
                            <p role="status" className="m-auto py-6 text-text-secondary">{t('Loading documents...')}</p>
                        ) : !files.data.length ? (
                            <div className="m-auto flex flex-col items-center gap-3 py-6 text-text-secondary">
                                <FileText size={32} strokeWidth={1.4} />
                                {t('No documents in this mode')}
                            </div>
                        ) : (
                            <ul aria-live="polite" className="min-h-24 flex-1 divide-y divide-border-muted overflow-y-auto">
                                {files.data.map(file => (
                                    <li key={file.fileId} className="flex items-center gap-3 py-3">
                                        <FileText size={17} className="shrink-0 text-text-secondary" />
                                        <div className="min-w-0 flex-1">
                                            <p className="truncate text-[13px] font-medium" title={file.fileName}>{file.fileName}</p>
                                            <p className="mt-0.5 flex items-center gap-1 text-xs text-text-secondary">
                                                {file.status === 'ready' && <Check size={13} className="text-accent-primary" />}
                                                {['failed', 'ocr_required'].includes(file.status) && <AlertCircle size={13} className="text-orange-500" />}
                                                {t(fileStatus[file.status] ?? 'Status unknown')}
                                            </p>
                                        </div>
                                        {removing === file.fileId ? (
                                            <div className="flex shrink-0 gap-3 text-xs">
                                                <button onClick={() => setRemoving(undefined)}>{t('Cancel')}</button>
                                                <button onClick={() => run('remove')} className="font-semibold text-red-500">{t('Remove from mode')}</button>
                                            </div>
                                        ) : (
                                            <button disabled={!!busy} onClick={() => setRemoving(file.fileId)}
                                                title={t('Remove from mode')} aria-label={t('Remove') + ' ' + file.fileName}
                                                className="p-2 text-text-secondary hover:text-red-500"><Trash2 size={15} /></button>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        )}
                        <p className="border-t border-border-muted pt-3 text-xs leading-5 text-text-secondary">
                            {mode.isActive ? t('This mode is active.') : t('Activate this mode to use its documents in answers.')}
                            {' '}{t('Relevant passages may be shared with your AI provider.')}
                        </p>
                    </section>
                </div>
            )}
        </div>
    );
}
