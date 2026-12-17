import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Briefcase, Check, FileText, Files, Loader2, RotateCcw } from 'lucide-react';
import { useT } from '../i18n';

const materialsKey = ['interview-materials'];
type Slot = 'resume' | 'job' | 'documents';

async function pickFor(upload: (path: string) => Promise<{ success: boolean; error?: string }>) {
    const file = await window.electronAPI.profileSelectFile();
    if (file.cancelled) return { success: true };
    return file.filePath ? upload(file.filePath) : { success: false, error: file.error };
}

/** Home screen: what this interview has, what is missing, and clearing it for the next one. */
export default function InterviewMaterials({ inMeeting }: { inMeeting: boolean }) {
    const t = useT();
    const client = useQueryClient();
    const [busy, setBusy] = useState<Slot | 'next'>();
    const [error, setError] = useState<string>();
    const [confirming, setConfirming] = useState(false);
    const [keepResume, setKeepResume] = useState(true);
    const { data } = useQuery({
        queryKey: materialsKey,
        queryFn: () => window.electronAPI.interviewMaterials(),
        retry: false,
        // An upload started in another panel has no start event.
        refetchInterval: query => query.state.data?.reading.resume || query.state.data?.reading.job ? 2000 : false,
    });

    useEffect(() => {
        const refresh = () => { void client.invalidateQueries({ queryKey: materialsKey }); };
        const offMaterials = window.electronAPI?.onInterviewMaterialsChanged?.(refresh);
        const offMode = window.electronAPI?.onModeChanged?.(refresh);
        return () => { offMaterials?.(); offMode?.(); };
    }, [client]);

    if (!data) return null;
    const { resume, job, documents, reading, modeId } = data;

    async function run(what: Slot | 'next', work: () => Promise<{ success: boolean; cancelled?: boolean; error?: string }>) {
        setBusy(what);
        setError(undefined);
        const result = await work().catch((): { success: false; cancelled?: boolean; error?: string } => ({ success: false }));
        if (!result.success && !result.cancelled) setError(result.error || t('Something went wrong. Please try again.'));
        await client.invalidateQueries({ queryKey: materialsKey });
        setBusy(undefined);
    }

    const slots: { id: Slot; icon: typeof FileText; title: string; add: string; has: string | null; start: () => void }[] = [
        {
            id: 'resume', icon: FileText, title: t('Résumé'), add: t('Add résumé'),
            has: resume === null ? null : resume || t('Added'),
            start: () => run('resume', () => pickFor(window.electronAPI.profileUploadResume)),
        },
        {
            id: 'job', icon: Briefcase, title: t('Job description'), add: t('Add job description'),
            has: job === null ? null : job || t('Added'),
            start: () => run('job', () => pickFor(window.electronAPI.profileUploadJD)),
        },
        {
            id: 'documents', icon: Files, title: t('Notes (optional)'), add: t('Add notes'),
            has: documents.map(file => file.fileName).join(', ') || null,
            start: () => run('documents', () => window.electronAPI.modesUploadReferenceFile(modeId!)),
        },
    ];
    const heading = resume === null && job === null ? t('Add your résumé and the job description')
        : resume === null ? t('Add your résumé')
        : job === null ? t('Add the job description')
        : t('Ready for this interview');
    const removed = [job !== null && (job || t('the job description')),
        documents.length > 0 && (documents.length === 1 ? documents[0].fileName : `${documents.length} ${t('documents')}`)]
        .filter(Boolean).join(` ${t('and')} `);

    return (
        <section aria-label={t('Interview materials')} className="no-drag rounded-2xl border border-border-muted bg-bg-primary p-4">
            <div className="flex min-h-8 items-center justify-between gap-4">
                <div className="min-w-0">
                    <h2 className="text-[13px] font-semibold text-text-primary">{confirming ? t('Start the next interview?') : heading}</h2>
                    <p className="mt-0.5 text-xs text-text-secondary">
                        {confirming
                            ? `${t('Removes from OpenHelp:')} ${removed}. ${t('Your own files stay where they are. This cannot be undone.')}`
                            : t('Answers use these files. Without them, answers stay general.')}
                    </p>
                </div>
                {confirming ? (
                    <div className="flex shrink-0 items-center gap-3 text-xs">
                        {resume !== null && (
                            <label className="flex cursor-pointer items-center gap-1.5 text-text-secondary">
                                <input type="checkbox" checked={keepResume} onChange={event => setKeepResume(event.target.checked)} />
                                {t('Keep my résumé')}
                            </label>
                        )}
                        <button onClick={() => setConfirming(false)} className="px-2 py-1.5 text-text-secondary hover:text-text-primary">{t('Cancel')}</button>
                        <button
                            onClick={() => { setConfirming(false); void run('next', () => window.electronAPI.interviewNext({ keepResume })); }}
                            className="rounded-md bg-red-500/10 px-3 py-1.5 font-semibold text-red-500 hover:bg-red-500/20"
                        >
                            {t('Remove')}
                        </button>
                    </div>
                ) : (job !== null || documents.length > 0) && (
                    <button
                        disabled={inMeeting || !!busy}
                        onClick={() => { setKeepResume(true); setError(undefined); setConfirming(true); }}
                        className="flex shrink-0 items-center gap-1.5 rounded-md border border-border-muted px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-elevated disabled:opacity-50"
                    >
                        <RotateCcw size={13} /> {t('Next interview')}
                    </button>
                )}
            </div>
            <div className="mt-3 grid grid-cols-3 gap-3">
                {slots.map(({ id, icon: Icon, title, add, has, start }) => {
                    const working = busy === id || (id !== 'documents' && reading[id]);
                    return (
                        <div key={id} className={`flex min-w-0 items-center gap-2.5 rounded-xl border px-3 py-2.5 ${has ? 'border-border-muted' : 'border-dashed border-border-muted'}`}>
                            {has ? <Check size={16} className="shrink-0 text-emerald-500" /> : <Icon size={16} className="shrink-0 text-text-secondary" />}
                            <div className="min-w-0 flex-1">
                                <p className="text-xs font-medium text-text-primary">{title}</p>
                                <p className="truncate text-[11px] text-text-secondary" title={has ?? undefined}>{has ?? t('Not added')}</p>
                            </div>
                            <button
                                disabled={!!busy || working || (id === 'documents' && !modeId)}
                                onClick={start}
                                aria-label={has && id !== 'documents' ? `${t('Replace')} ${title}` : add}
                                className={`flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-semibold disabled:opacity-50 ${has ? 'text-text-secondary hover:text-text-primary' : 'bg-text-primary text-bg-primary hover:opacity-90'}`}
                            >
                                {working ? <><Loader2 size={12} className="animate-spin" /> {t('Reading...')}</> : has && id !== 'documents' ? t('Replace') : t('Add')}
                            </button>
                        </div>
                    );
                })}
            </div>
            {error && <p role="alert" className="mt-3 flex items-center gap-1.5 text-xs text-text-primary"><AlertCircle size={14} className="shrink-0 text-red-500" />{error}</p>}
        </section>
    );
}
