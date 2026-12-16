import React from 'react';
import mark from './icon.png';

export const OpenHelpLogoMark: React.FC<{ size?: number; className?: string }> = ({
    size = 18,
    className = '',
}) => <img src={mark} width={size} height={size} className={className} alt="" />;
