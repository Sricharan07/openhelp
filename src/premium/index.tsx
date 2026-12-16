/**
 * Optional feature modules. Availability depends on included source, never payment.
 */
import React from 'react';

const NullComponent: React.FC<any> = () => null;
const profileVisualizer = import.meta.glob<any>('../../premium/src/ProfileVisualizer.tsx', { eager: true });
const negotiationCard = import.meta.glob<any>('../../premium/src/NegotiationCoachingCard.tsx', { eager: true });
const modesSettings = import.meta.glob<any>('../../premium/src/ModesSettings.tsx', { eager: true });
const roleInsight = import.meta.glob<any>('../../premium/src/RoleInsightPanel.tsx', { eager: true });

function get<T>(mods: Record<string, any>, name: string, fallback: T): T {
  const mod = Object.values(mods)[0];
  return mod?.[name] ?? fallback;
}

export const ProfileVisualizer = get(profileVisualizer, 'ProfileVisualizer', NullComponent);
export const NegotiationCoachingCard = get(negotiationCard, 'NegotiationCoachingCard', NullComponent);
export const ModesSettings = get(modesSettings, 'default', NullComponent);
export const RoleInsightPanel = get(roleInsight, 'RoleInsightPanel', NullComponent);
