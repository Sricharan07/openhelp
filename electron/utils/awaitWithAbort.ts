/** Release a caller even when an SDK ignores cancellation; absorb late settlement. */
export function awaitWithAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const cleanup = () => signal.removeEventListener('abort', onAbort);
        const onAbort = () => {
            cleanup();
            const error = signal.reason instanceof Error
                ? signal.reason : Object.assign(new Error(String(signal.reason ?? 'Cancelled')), { name: 'AbortError' });
            reject(error);
        };
        pending.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
    });
}
