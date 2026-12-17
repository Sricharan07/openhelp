import React, { useEffect, useState } from 'react';
import { Info } from 'lucide-react';

type Mode = Awaited<ReturnType<typeof window.electronAPI.modesGetAll>>[number] & { isBuiltin?: boolean };

// The two modes whose policy receives the resume and job description:
// MODE_POLICIES.profileSources is [] for every other one (see
// electron/context-intelligence/policies/mode-policy-registry.ts). If that
// registry gains another profile-aware mode, this list moves with it.
const INTERVIEW_TEMPLATES = ['looking-for-work', 'technical-interview'];

const strong: React.CSSProperties = { color: 'var(--pi-secondary)', fontWeight: 500 };

/**
 * Closes the Identity section's two file cards, so it is deliberately
 * borderless: a third box would read as another upload target. With a resume in
 * use it says whether the active mode can see it, because an upload that the
 * mode ignores looks exactly like one that works.
 */
export default function ProfileModeNote({ inUse }: { inUse: boolean }) {
    const [modes, setModes] = useState<Mode[]>();
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let mounted = true;
        const refresh = () => {
            void window.electronAPI?.modesGetAll?.()
                .then(list => { if (mounted) { setModes(list); setFailed(false); } })
                .catch(() => { /* keep the general note */ });
        };
        refresh();
        const unsubscribe = window.electronAPI?.onModeChanged?.(refresh);
        return () => { mounted = false; unsubscribe?.(); };
    }, []);

    const active = modes?.find(mode => mode.isActive);
    const candidates = modes?.filter(mode => mode.templateType === 'looking-for-work') ?? [];
    const interview = candidates.find(mode => mode.isBuiltin) ?? candidates[0];

    async function turnOn() {
        if (!interview || busy) return;
        setBusy(true);
        const result = await window.electronAPI.modesSetActive(interview.id).catch((): null => null);
        setFailed(!result?.success);
        setBusy(false);
    }

    let text: React.ReactNode;
    let offer = false;
    if (!inUse || !modes?.length) {
        text = <>Used only in <span style={strong}>Looking for work</span> and <span style={strong}>Technical Interview</span> modes. Other modes never receive them.</>;
    } else if (active && INTERVIEW_TEMPLATES.includes(active.templateType)) {
        text = <><span style={strong}>{active.name}</span> mode is on, so answers can use these files.</>;
    } else {
        offer = !!interview;
        text = active
            ? <><span style={strong}>{active.name}</span> mode is on, so answers do not use these files.</>
            : <>No mode is on, so answers do not use these files.</>;
    }

    return (
        <div data-testid="profile-mode-note" role="status" style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 2 }}>
            <Info size={12} style={{ color: 'var(--pi-tertiary)', flexShrink: 0 }} />
            <p style={{ flex: 1, fontSize: 11, color: 'var(--pi-tertiary)', margin: 0, lineHeight: 1.5 }}>
                {text}{failed && ' Could not change the mode. Please try again.'}
            </p>
            {offer && (
                <button className="pi-pill-btn pi-pill-btn--primary pi-press" disabled={busy} onClick={turnOn} style={{ flexShrink: 0 }}>
                    Turn on {interview!.name}
                </button>
            )}
        </div>
    );
}
