import { stat } from 'node:fs/promises';

export interface PreparedImage { mimeType: string; data: string }

interface Entry {
    identity: string;
    promise: Promise<PreparedImage>;
    expiresAt: number;
    chars: number;
}

/** Bounded, file-versioned cache shared by background preparation and dispatch. */
export class PreparedImageCache {
    private entries = new Map<string, Entry>();
    private generation = 0;

    constructor(
        private prepare: (path: string) => Promise<PreparedImage>,
        private maxEntries = 8,
        private maxChars = 16 * 1024 * 1024,
        private ttlMs = 30_000,
    ) {}

    async get(path: string): Promise<PreparedImage> {
        const generation = this.generation;
        const metadata = await stat(path);
        if (generation !== this.generation) return this.prepare(path);
        const identity = `${metadata.ino}:${metadata.size}:${metadata.mtimeMs}:${metadata.ctimeMs}`;
        const now = Date.now();
        for (const [key, entry] of this.entries) {
            if (entry.expiresAt <= now) this.entries.delete(key);
        }
        const cached = this.entries.get(path);
        if (cached?.identity === identity) {
            this.entries.delete(path);
            this.entries.set(path, cached);
            return cached.promise;
        }
        const entry: Entry = {
            identity, expiresAt: now + this.ttlMs, chars: 0,
            promise: Promise.resolve().then(() => this.prepare(path)),
        };
        this.entries.set(path, entry);
        this.trim();
        try {
            const prepared = await entry.promise;
            entry.chars = prepared.data.length;
            this.trim();
            return prepared;
        } catch (error) {
            if (this.entries.get(path) === entry) this.entries.delete(path);
            throw error;
        }
    }

    clear(): void { this.generation++; this.entries.clear(); }

    private trim(): void {
        let chars = [...this.entries.values()].reduce((total, entry) => total + entry.chars, 0);
        while (this.entries.size > this.maxEntries || chars > this.maxChars) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined) break;
            chars -= this.entries.get(oldest)!.chars;
            this.entries.delete(oldest);
        }
    }
}
