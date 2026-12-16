

const RELEASE_NOTE_BULLET_SECTIONS = new Set(["What's New", "Improvements", "Fixes", "Technical"]);

export interface ReleaseNoteSection {
    title: string;
    items: string[];
}

export interface ParsedReleaseNotes {
    version: string;
    summary: string;
    sections: ReleaseNoteSection[];
    fullBody: string; // Fallback
    url: string;
}

export class ReleaseNotesManager {
    private static instance: ReleaseNotesManager;
    private cachedNotes: ParsedReleaseNotes | null = null;

    private constructor() { }

    public static getInstance(): ReleaseNotesManager {
        if (!ReleaseNotesManager.instance) {
            ReleaseNotesManager.instance = new ReleaseNotesManager();
        }
        return ReleaseNotesManager.instance;
    }

    public async fetchReleaseNotes(version: string, forceRefresh = false): Promise<ParsedReleaseNotes | null> {
        // This fork has no upstream update feed.
        return null;
    }

    private parseReleaseNotes(body: string, version: string, url: string): ParsedReleaseNotes {
        console.log(`[ReleaseNotesManager] Parsing body for ${version}. Length: ${body.length}`);

        const sections: ReleaseNoteSection[] = [];
        let summary = "";

        const normalizedBody = body.replace(/\r\n/g, "\n");
        const headingMatches = [...normalizedBody.matchAll(/^#{2,3}\s+(.+)$/gm)];

        for (let i = 0; i < headingMatches.length; i++) {
            const match = headingMatches[i];
            const nextMatch = headingMatches[i + 1];
            const title = this.normalizeHeadingTitle(match[1]);
            if (!title) continue;

            const contentStart = (match.index ?? 0) + match[0].length;
            const contentEnd = nextMatch?.index ?? normalizedBody.length;
            const content = normalizedBody.slice(contentStart, contentEnd).trim();
            const contentLines = content.split('\n');

            if (title === 'Summary') {
                summary = content.replace(/\n/g, ' ').trim();
                console.log(`[ReleaseNotesManager] Found Summary: "${summary.substring(0, 50)}..."`);
                continue;
            }

            if (!RELEASE_NOTE_BULLET_SECTIONS.has(title)) continue;

            const items = contentLines
                .map((line) => line.trim())
                .filter((line) => line.startsWith('- ') || line.startsWith('* '))
                .map((line) => line.substring(2).trim())
                .filter(Boolean);

            if (items.length > 0) {
                sections.push({ title, items });
                console.log(`[ReleaseNotesManager] Found Section: "${title}" (${items.length} items)`);
            } else {
                console.warn(`[ReleaseNotesManager] Section "${title}" found but no valid bullet points extracted.`);
            }
        }

        return {
            version,
            summary,
            sections,
            fullBody: body,
            url
        };
    }

    private normalizeHeadingTitle(rawTitle: string): string | null {
        const normalized = rawTitle
            .replace(/^\s*[^\p{L}\p{N}'’]+/u, '')
            .replace(/[*_`#]/g, '')
            .replace(/[’]/g, "'")
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();

        if (!normalized) return null;
        if (normalized === 'summary') return 'Summary';
        if (normalized.includes("what's new") || normalized.includes('whats new')) return "What's New";
        if (normalized.includes('technical')) return 'Technical';
        if (normalized.includes('improvement')) return 'Improvements';
        if (normalized.includes('fix')) return 'Fixes';
        return null;
    }

    public getCachedNotes(): ParsedReleaseNotes | null {
        return this.cachedNotes;
    }
}
