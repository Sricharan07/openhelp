/**
 * An invite to the OpenHelp pilot includes live transcription: ElevenLabs, through the
 * OpenHelp server. Invited users always get it. Any other speech service saved on their
 * computer would send their meetings somewhere the invite does not cover.
 */
export function speechProvider<T extends string>(
    saved: T | undefined,
    { pilot, hasInviteKey }: { pilot: boolean; hasInviteKey: boolean },
): T | 'openhelp' | 'none' {
    if (pilot && hasInviteKey) return 'openhelp';
    return saved || 'none';
}
