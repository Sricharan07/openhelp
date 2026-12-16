// Only explicitly built pilot installers have a fixed, public service origin.
// Source builds remain offline by default. Never bundle an invite or provider key.
declare const __OPENHELP_PILOT__: boolean;
export const pilotBuild = typeof __OPENHELP_PILOT__ !== 'undefined' && __OPENHELP_PILOT__;
export const PILOT_ORIGIN = 'https://openhelp.vibefail.wtf';
export const DISABLED_ORIGIN = 'https://api.openhelp.invalid';

export function openHelpOrigin(): string {
    if (pilotBuild) return PILOT_ORIGIN;
    const value = process.env.OPENHELP_API_URL?.trim();
    if (!value) return DISABLED_ORIGIN;
    try {
        const url = new URL(value);
        const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
        if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return DISABLED_ORIGIN;
        if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return DISABLED_ORIGIN;
        return url.origin;
    } catch {
        return DISABLED_ORIGIN;
    }
}

export function openHelpTranscriptionUrl(): string {
    return openHelpOrigin().replace(/^http/, 'ws') + '/v1/transcribe';
}

export async function verifyPilotInvite(key: string, request = fetch): Promise<string | null> {
    const invalid = 'That invite is invalid or has been revoked.';
    const offline = 'Could not reach OpenHelp. Check your connection and try again.';
    if (!/^openhelp_sk_[A-Za-z0-9_-]{43}$/.test(key)) return invalid;
    try {
        const response = await request(PILOT_ORIGIN + '/v1/pro/verify', {
            method: 'POST', headers: { Authorization: 'Bearer ' + key },
            redirect: 'error', signal: AbortSignal.timeout(10000),
        });
        if (response.status === 401 || response.status === 403) return invalid;
        if (!response.ok) return offline;
        const body = await response.json();
        return body?.ok === true && body.has_pro === true ? null : invalid;
    } catch {
        return offline;
    }
}
