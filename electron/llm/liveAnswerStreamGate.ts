/** Hold only a short initial prefix; never paint sentinels or internal envelopes. */
export class LiveAnswerStreamGate {
    private prefix = '';
    private opened = false;
    private held = false;

    constructor(private readonly allowStructuredMarkdown = false) {}

    push(chunk: string): string {
        if (this.held) return '';
        if (this.opened) return chunk;
        this.prefix += chunk;
        let seen = this.prefix.trimStart();
        if (!seen) return '';
        const sentinel = '[[NO_ACTION]]';
        if (sentinel.startsWith(seen.toUpperCase())) return '';
        if (seen.toUpperCase().startsWith(sentinel)) {
            this.prefix = seen.slice(sentinel.length).trimStart();
            seen = this.prefix;
            if (!seen) return '';
        }
        // Final-answer cleanup owns JSON/XML recovery and wrong-shaped drafts.
        if (/^(?:<|\{)/.test(seen)
            || (!this.allowStructuredMarkdown && /^(?:#{1,6}\s|```)/.test(seen))) {
            this.held = true;
            return '';
        }
        if (seen.length < 32) return '';
        this.opened = true;
        const visible = this.prefix;
        this.prefix = '';
        return visible;
    }

    finish(): string {
        if (this.held || this.opened) return '';
        const tail = this.prefix;
        this.prefix = '';
        return /^\s*(?:\[\[|<|\{)/.test(tail)
            || (!this.allowStructuredMarkdown && /^\s*(?:#{1,6}\s|```)/.test(tail)) ? '' : tail;
    }
}
