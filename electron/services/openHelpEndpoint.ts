// There is no bundled managed service. A reserved origin keeps all fallback
// URLs non-routable, including when a stored profile is opened without its env.
export const DISABLED_ORIGIN = 'https://api.openhelp.invalid';

export function openHelpOrigin(): string {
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
