export type LiveEventKind =
  | 'transcript'
  | 'screen'
  | 'user_action'
  | 'assistant_answer'
  | 'source_retrieval'
  | 'system_status';

export type LiveActor = 'interviewer' | 'candidate' | 'assistant' | 'system';

export interface LiveEvent {
  readonly id: string;
  readonly sequence: number;
  readonly kind: LiveEventKind;
  readonly actor: LiveActor;
  readonly occurredAt: number;
  readonly receivedAt: number;
  readonly final: boolean;
  readonly confidence?: number;
  readonly text?: string;
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
}

export interface LiveSessionStatePatch {
  sessionSummary?: string | null;
  currentGoal?: string | null;
  assumptions?: readonly string[];
  decisions?: readonly string[];
  unresolvedQuestions?: readonly string[];
  designNodes?: readonly string[];
  codeArtifact?: string | null;
}

export interface LiveSessionState {
  readonly latestInterviewerTurn: string;
  readonly latestCandidateTurn: string;
  readonly latestAssistantAnswer: string;
  readonly latestScreenSummary: string;
  readonly sessionSummary: string;
  readonly currentGoal: string;
  readonly assumptions: readonly string[];
  readonly decisions: readonly string[];
  readonly unresolvedQuestions: readonly string[];
  readonly designNodes: readonly string[];
  readonly codeArtifact: string;
}

export interface LiveTimelineSnapshot {
  readonly sessionStartedAt: number;
  readonly capturedAt: number;
  readonly events: readonly LiveEvent[];
  readonly state: LiveSessionState;
}

export interface LiveLatencySnapshot {
  readonly count: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly maxMs: number | null;
}

const HISTORY_COMPACTION_THRESHOLD = 1_000;
const MAX_TEXT_CHARS = 6_000;
const MAX_STATE_ITEMS = 24;
const DUPLICATE_WINDOW_MS = 750;

const cleanText = (value: unknown, cap = MAX_TEXT_CHARS): string =>
  String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ').trim().slice(0, cap);

const escapeXml = (value: string): string => value.replace(/[&<>"']/g, (c) => {
  if (c === '&') return '&amp;';
  if (c === '<') return '&lt;';
  if (c === '>') return '&gt;';
  if (c === '"') return '&quot;';
  return '&apos;';
});

const boundedUnique = (items: readonly string[] | undefined, cap = MAX_STATE_ITEMS): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items ?? []) {
    const item = cleanText(raw, 500);
    const key = item.toLowerCase();
    if (!item || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.slice(-cap);
};

function fitEscapedText(text: string, budget: number): string {
  const escaped = escapeXml(text);
  if (escaped.length <= budget) return escaped;
  const marker = '... [truncated]';
  const prefix = escaped.slice(0, Math.max(0, budget - marker.length)).replace(/&[^;]*$/, '');
  return prefix + marker.slice(0, Math.max(0, budget - prefix.length));
}

function percentile(values: readonly number[], fraction: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return Math.round(sorted[index]);
}

/**
 * Session-local append-only event stream for the live copilot. It stores data,
 * ordering and recency only. It deliberately performs no semantic workflow
 * classification; the generation model interprets the resulting context.
 */
export class LiveSessionTimeline {
  private events: LiveEvent[] = [];
  private sequence = 0;
  private revision = 0;
  private semanticStateRevision: number | null = null;
  private semanticStateUpdatedAt: number | null = null;
  private sessionStartedAt = Date.now();
  private readonly latencies = new Map<string, number[]>();
  private state: LiveSessionState = this.emptyState();

  append(input: {
    kind: LiveEventKind;
    actor: LiveActor;
    occurredAt?: number;
    receivedAt?: number;
    final?: boolean;
    confidence?: number;
    text?: string;
    metadata?: Record<string, string | number | boolean | null | undefined>;
  }): LiveEvent | null {
    const receivedAt = Number.isFinite(input.receivedAt) ? Number(input.receivedAt) : Date.now();
    const occurredAt = Number.isFinite(input.occurredAt) ? Number(input.occurredAt) : receivedAt;
    const text = cleanText(input.text);
    const final = input.final !== false;

    const previous = this.events[this.events.length - 1];
    if (previous && previous.kind === input.kind && previous.actor === input.actor
      && previous.final === final && previous.text === text
      && Math.abs(previous.occurredAt - occurredAt) <= DUPLICATE_WINDOW_MS) {
      return null;
    }

    const metadataEntries: Array<readonly [string, string | number | boolean]> = [];
    for (const [key, value] of Object.entries(input.metadata ?? {})) {
      if (value === null || value === undefined) continue;
      metadataEntries.push([key, typeof value === 'string' ? cleanText(value, 500) : value]);
    }
    const event: LiveEvent = Object.freeze({
      id: `live-${++this.sequence}`,
      sequence: this.sequence,
      kind: input.kind,
      actor: input.actor,
      occurredAt,
      receivedAt,
      final,
      ...(Number.isFinite(input.confidence) ? { confidence: Number(input.confidence) } : {}),
      ...(text ? { text } : {}),
      ...(metadataEntries.length ? { metadata: Object.freeze(Object.fromEntries(metadataEntries)) } : {}),
    });

    // Provider partials are cumulative and high-volume. A newer partial or its
    // final replaces the outstanding partial for that actor, so prompts never
    // contain both "tell me ab" and "tell me about your project" as separate
    // turns. Finals themselves remain append-only.
    if (input.kind === 'transcript') {
      this.events = this.events.filter((item) => !(
        item.kind === 'transcript' && item.actor === input.actor && !item.final
      ));
    }
    this.events.push(event);
    if (event.final) this.revision++;
    // Raw history is removed only after SessionTracker commits a successful
    // summary. An unavailable summarizer must never silently erase evidence.
    this.reduce(event);
    return event;
  }

  recordLatency(metric: string, durationMs: number): void {
    if (!metric || !Number.isFinite(durationMs) || durationMs < 0) return;
    const values = this.latencies.get(metric) ?? [];
    values.push(Math.round(durationMs));
    this.latencies.set(metric, values.slice(-500));
  }

  getLatency(metric: string): LiveLatencySnapshot {
    const values = this.latencies.get(metric) ?? [];
    return Object.freeze({
      count: values.length,
      p50Ms: percentile(values, 0.5),
      p95Ms: percentile(values, 0.95),
      maxMs: values.length ? Math.max(...values) : null,
    });
  }

  getState(): LiveSessionState {
    return this.state;
  }

  getRevision(): number {
    return this.revision;
  }

  applyStatePatch(patch: LiveSessionStatePatch): void {
    this.revision++;
    this.semanticStateRevision = this.revision;
    this.semanticStateUpdatedAt = Date.now();
    this.state = Object.freeze({
      ...this.state,
      ...(patch.sessionSummary !== undefined ? { sessionSummary: cleanText(patch.sessionSummary, 4_000) } : {}),
      ...(patch.currentGoal !== undefined ? { currentGoal: cleanText(patch.currentGoal, 500) } : {}),
      ...(patch.assumptions ? { assumptions: boundedUnique(patch.assumptions) } : {}),
      ...(patch.decisions ? { decisions: boundedUnique(patch.decisions) } : {}),
      ...(patch.unresolvedQuestions ? { unresolvedQuestions: boundedUnique(patch.unresolvedQuestions) } : {}),
      ...(patch.designNodes ? { designNodes: boundedUnique(patch.designNodes) } : {}),
      ...(patch.codeArtifact !== undefined ? { codeArtifact: cleanText(patch.codeArtifact, 12_000) } : {}),
    });
  }

  getHistoryCompactionBatch(): readonly LiveEvent[] {
    if (this.events.length <= HISTORY_COMPACTION_THRESHOLD) return [];
    const batch: LiveEvent[] = [];
    let chars = 0;
    for (const event of this.events) {
      if (!event.final) continue;
      const size = JSON.stringify(event).length;
      if (chars + size > 24_000 || batch.length >= 400) break;
      batch.push(event);
      chars += size;
    }
    return batch;
  }

  commitHistoryCompaction(batch: readonly LiveEvent[]): void {
    const ids = new Set(batch.map((event) => event.id));
    this.events = this.events.filter((event) => !ids.has(event.id));
  }

  snapshot(options: { sinceMs?: number; maxEvents?: number; now?: number } = {}): LiveTimelineSnapshot {
    const now = options.now ?? Date.now();
    const since = options.sinceMs ? now - options.sinceMs : -Infinity;
    const maxEvents = Math.max(1, options.maxEvents ?? 100);
    const eligible = this.events.filter((event) => event.occurredAt >= since);
    const headCount = Math.min(24, Math.floor(maxEvents / 5));
    const events = eligible.length <= maxEvents
      ? eligible
      : [
          ...eligible.slice(0, headCount),
          ...eligible.slice(-(maxEvents - headCount)),
        ];
    return Object.freeze({
      sessionStartedAt: this.sessionStartedAt,
      capturedAt: now,
      events: Object.freeze([...events]),
      state: this.state,
    });
  }

  formatForModel(options: { sinceMs?: number; maxEvents?: number; maxChars?: number; now?: number; includeState?: boolean } = {}): string {
    const now = options.now ?? Date.now();
    const snap = this.snapshot({ sinceMs: options.sinceMs, maxEvents: options.maxEvents ?? 240, now });
    const maxChars = Math.max(2_000, options.maxChars ?? 18_000);
    const stateBudget = Math.min(6_000, Math.floor(maxChars * 0.4));
    const fields: Array<[string, string, number]> = [
      ['Current goal', snap.state.currentGoal, 1],
      ['Assumptions', snap.state.assumptions.join(' | '), 2],
      ['Decisions', snap.state.decisions.join(' | '), 2],
      ['Unresolved', snap.state.unresolvedQuestions.join(' | '), 1],
      ['Design state', snap.state.designNodes.join(' | '), 2],
      ['Current code artifact', snap.state.codeArtifact, 4],
      ['Latest interviewer turn', snap.state.latestInterviewerTurn, 2],
      ['Latest candidate turn', snap.state.latestCandidateTurn, 2],
      ['Latest screen', snap.state.latestScreenSummary, 1],
      ['Session summary', snap.state.sessionSummary, 2],
      ['Latest assistant answer', snap.state.latestAssistantAnswer, 1],
    ].filter(([, text]) => Boolean(text)) as Array<[string, string, number]>;
    const labelChars = fields.reduce((sum, [label]) => sum + label.length + 3, 0);
    const totalWeight = fields.reduce((sum, [, , weight]) => sum + weight, 0);
    const contentBudget = Math.max(0, stateBudget - labelChars);
    // Every populated field owns a share; a long assistant response cannot
    // consume the code, constraints or corrected architecture's allocation.
    const stateBody = fields.map(([label, text, weight]) =>
      `${label}: ${fitEscapedText(text, Math.floor(contentBudget * weight / totalWeight))}`,
    ).join('\n');
    const renderEvent = (event: LiveEvent, budget = Infinity): string | null => {
      const ageMs = Math.max(0, now - event.occurredAt);
      const at = new Date(event.occurredAt).toISOString();
      const meta = event.metadata && Object.keys(event.metadata).length
        ? ` metadata="${escapeXml(JSON.stringify(event.metadata))}"` : '';
      const opening = `<event seq="${event.sequence}" at="${at}" age_ms="${ageMs}" kind="${event.kind}" actor="${event.actor}" final="${event.final}"${meta}>`;
      const closing = '</event>';
      const bodyBudget = budget - opening.length - closing.length;
      if (bodyBudget < 32) return null;
      return opening + fitEscapedText(event.text ?? '', bodyBudget) + closing;
    };
    const eventLines: Array<{ line: string; event?: LiveEvent }> = [];
    let previousSequence: number | null = null;
    for (const event of snap.events) {
      if (previousSequence !== null && event.sequence > previousSequence + 1) {
        eventLines.push({ line: `<omitted_events count="${event.sequence - previousSequence - 1}" reason="context_budget" />` });
      }
      eventLines.push({ line: renderEvent(event)!, event });
      previousSequence = event.sequence;
    }
    // includeState=false: the working-memory updater receives the state once, as previous_state.
    const stateBlock = options.includeState === false ? '' : `<state semantic_memory_stale="${this.semanticStateRevision === null || this.semanticStateRevision !== this.revision}" semantic_updated_at="${this.semanticStateUpdatedAt === null ? 'unavailable' : new Date(this.semanticStateUpdatedAt).toISOString()}" recency_rule="newer_timeline_evidence_overrides_semantic_memory">
${stateBody}
</state>
`;
    const prefix = `<live_session now="${new Date(now).toISOString()}" started_at="${new Date(snap.sessionStartedAt).toISOString()}">
${stateBlock}<timeline chronological="true">
`;
    const suffix = `\n</timeline>\n</live_session>`;
    const eventBudget = Math.max(0, maxChars - prefix.length - suffix.length - 80);
    const boundedEvents: string[] = [];
    const selected = new Set<number>();
    const fitEventLine = (index: number, remaining: number): string | null => {
      const { line, event } = eventLines[index];
      if (!event) return line.length + 1 <= remaining ? line : null;
      // One code answer must not displace all the spoken turns preceding it.
      const share = event.actor === 'assistant' ? 0.25 : 0.5;
      const budget = Math.min(remaining - 1, Math.floor(eventBudget * share));
      return line.length <= budget ? line : renderEvent(event, budget);
    };
    let used = 0;
    const gapIndex = eventLines.findIndex(({ line }) => line.startsWith('<omitted_events'));
    if (gapIndex >= 0) {
      const headBudget = Math.floor(eventBudget * 0.3);
      for (let index = 0; index <= gapIndex; index++) {
        const line = fitEventLine(index, headBudget - used);
        if (!line) continue;
        selected.add(index);
        boundedEvents.push(line);
        used += line.length + 1;
      }
    }
    const tail: string[] = [];
    for (let index = eventLines.length - 1; index > gapIndex; index--) {
      const line = fitEventLine(index, eventBudget - used);
      if (!line) continue;
      selected.add(index);
      tail.unshift(line);
      used += line.length + 1;
    }
    boundedEvents.push(...tail);
    const omitted = eventLines.filter(({ event }, index) => event && !selected.has(index)).length;
    if (omitted) boundedEvents.unshift(`<omitted_events count="${omitted}" reason="context_budget" />`);
    return `${prefix}${boundedEvents.join('\n')}${suffix}`;
  }

  /** Who said what, newest lines first to survive the budget. No app events, no timestamps. */
  formatConversation(maxChars = 20_000): string {
    const lines: string[] = [];
    let used = 0;
    for (const { kind, actor, final, text } of [...this.events].reverse()) {
      const who = kind === 'assistant_answer' ? 'You (planned)'
        : kind !== 'transcript' || !final ? '' : actor === 'interviewer' ? 'Interviewer' : actor === 'candidate' ? 'You' : '';
      if (!who || !text) continue;
      const line = `${who}: ${text.replace(/\s+/g, ' ')}`;
      used += line.length + 1;
      if (used > maxChars) break;
      lines.unshift(line);
    }
    return lines.join('\n');
  }

  reset(): void {
    this.events = [];
    this.sequence = 0;
    this.revision = 0;
    this.semanticStateRevision = null;
    this.semanticStateUpdatedAt = null;
    this.sessionStartedAt = Date.now();
    this.latencies.clear();
    this.state = this.emptyState();
  }

  private reduce(event: LiveEvent): void {
    if (!event.final) return;
    const text = event.text ?? '';
    if (event.kind === 'transcript' && event.actor === 'interviewer' && text) {
      this.state = Object.freeze({ ...this.state, latestInterviewerTurn: text });
    } else if (event.kind === 'transcript' && event.actor === 'candidate' && text) {
      this.state = Object.freeze({ ...this.state, latestCandidateTurn: text });
    } else if (event.kind === 'assistant_answer' && text) {
      this.state = Object.freeze({ ...this.state, latestAssistantAnswer: text });
    } else if (event.kind === 'screen') {
      this.state = Object.freeze({ ...this.state, latestScreenSummary: text || String(event.metadata?.title ?? '') });
    }
  }

  private emptyState(): LiveSessionState {
    return Object.freeze({
      latestInterviewerTurn: '',
      latestCandidateTurn: '',
      latestAssistantAnswer: '',
      latestScreenSummary: '',
      sessionSummary: '',
      currentGoal: '',
      assumptions: Object.freeze([]),
      decisions: Object.freeze([]),
      unresolvedQuestions: Object.freeze([]),
      designNodes: Object.freeze([]),
      codeArtifact: '',
    });
  }
}
