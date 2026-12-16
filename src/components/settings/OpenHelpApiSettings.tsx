import React, { useEffect, useRef, useState } from 'react';
import { KeyRound, Loader2, Save, Trash2 } from 'lucide-react';
import { useT } from '../../i18n';

interface OpenHelpApiSettingsProps {
    initialIsSaved?: boolean;
    afterKeySection?: React.ReactNode;
}

export const OpenHelpApiSettings: React.FC<OpenHelpApiSettingsProps> = ({
    initialIsSaved = false,
    afterKeySection,
}) => {
    const t = useT();
    const [isSaved, setIsSaved] = useState(initialIsSaved);
    const [isPilot, setIsPilot] = useState(false);
    const [apiKey, setApiKey] = useState('');
    const [isLoading, setIsLoading] = useState(true);
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const pendingRef = useRef(false);

    useEffect(() => {
        let cancelled = false;
        window.electronAPI.getStoredCredentials()
            .then((credentials) => {
                if (!cancelled) {
                    setIsSaved(!!credentials.hasOpenHelpKey);
                    setIsPilot(!!credentials.pilotBuild);
                }
            })
            .catch(() => {
                if (!cancelled) setError(t('Could not read saved credentials. Reopen this panel to retry.'));
            })
            .finally(() => {
                if (!cancelled) setIsLoading(false);
            });
        return () => { cancelled = true; };
    }, [t]);

    const saveKey = async (remove = false) => {
        if (pendingRef.current || isLoading) return;
        const value = remove ? '' : apiKey.trim();
        if (!remove && !value.startsWith('openhelp_sk_')) {
            setError(t('Enter a valid OpenHelp API key.'));
            return;
        }
        pendingRef.current = true;
        setIsSaving(true);
        setError(null);
        try {
            const result = await window.electronAPI.setOpenHelpApiKey(value);
            if (!result.success) {
                setError(result.error || t('Could not save the key. Try again.'));
                return;
            }
            setIsSaved(!remove);
            setApiKey('');
        } catch {
            setError(t('Could not save the key. Try again.'));
        } finally {
            pendingRef.current = false;
            setIsSaving(false);
        }
    };

    return (
        <section className="space-y-3" aria-labelledby="managed-provider-key-heading">
            <h3 id="managed-provider-key-heading" className="text-sm font-semibold text-text-primary flex items-center gap-2">
                <KeyRound size={16} aria-hidden="true" />
                {isPilot ? 'OpenHelp pilot' : t('Optional managed provider')}
            </h3>
            <p className="text-xs text-text-secondary leading-relaxed">
                {isPilot ? 'Hosted by openhelp.vibefail.wtf. Chat uses Anthropic or OpenAI. Live audio goes to ElevenLabs.'
                    : t('Only for a self-hosted server configured with OPENHELP_API_URL. For direct access, use AI Providers and Audio instead.')}
            </p>
            <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void saveKey(); }}>
                <label className="block text-xs font-medium text-text-primary" htmlFor="managed-provider-key">
                    {isPilot ? 'Invite key' : t('OpenHelp API key')}
                </label>
                <input
                    id="managed-provider-key"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={apiKey}
                    onChange={(event) => { setApiKey(event.target.value); setError(null); }}
                    placeholder={isSaved ? t('Key saved. Enter a replacement key.') : 'openhelp_sk_...'}
                    disabled={isLoading || isSaving}
                    className="w-full h-9 rounded-md border border-border-subtle bg-bg-input px-3 text-xs text-text-primary disabled:opacity-60"
                />
                <div className="flex flex-wrap items-center gap-2">
                    <button type="submit" disabled={isLoading || isSaving || !apiKey.trim()} className="inline-flex h-8 items-center gap-2 rounded-md bg-accent-primary px-3 text-xs font-medium text-bg-main disabled:opacity-50">
                        {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                        {t('Save key')}
                    </button>
                    {isSaved && (
                        <button type="button" onClick={() => void saveKey(true)} disabled={isLoading || isSaving} className="inline-flex h-8 items-center gap-2 rounded-md border border-border-subtle px-3 text-xs text-text-primary disabled:opacity-50">
                            <Trash2 size={14} />
                            {t('Remove key')}
                        </button>
                    )}
                    <span className="text-xs text-text-secondary" role="status">
                        {isLoading ? t('Loading credentials') : isSaved ? t('Key saved') : t('No managed key saved')}
                    </span>
                </div>
                {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
            </form>
            {afterKeySection}
        </section>
    );
};
