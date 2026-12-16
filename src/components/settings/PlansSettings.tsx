import React from 'react';
import { useT } from '../../i18n';
import { OpenHelpApiSettings } from './OpenHelpApiSettings';

interface PlansSettingsProps {
    initialHasOpenHelpKey?: boolean;
}

export const PlansSettings: React.FC<PlansSettingsProps> = ({
    initialHasOpenHelpKey = false,
}) => {
    const t = useT();
    return (
        <div className="space-y-6">
            <header>
                <h2 className="text-[17px] font-semibold text-text-primary">{t('Provider Keys')}</h2>
                <p className="text-[12px] text-text-secondary leading-relaxed mt-1.5">
                    {t('All included desktop features are free. AI and transcription usage is billed by your configured providers.')}
                </p>
            </header>
            <OpenHelpApiSettings initialIsSaved={initialHasOpenHelpKey} />
        </div>
    );
};
