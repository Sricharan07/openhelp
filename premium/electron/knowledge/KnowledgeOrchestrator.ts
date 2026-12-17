import * as path from 'path';
import { extractSafeDocumentText } from '../../../electron/services/SafeDocumentTextExtractor';
import { KnowledgeDatabaseManager } from './KnowledgeDatabaseManager';
import { createDocumentNodes } from './DocumentChunker';
import { heuristicJDExtract, heuristicResumeExtract } from './HeuristicExtractor';
import { detectCategoryHints } from './HybridSearchEngine';
import { classifyIntentWithContext, isGenericKnowledgeQuestion } from './IntentClassifier';
import { buildCandidateProfileBlock, buildGroundingBlock, buildTargetJobBlock } from './ProfileContextBuilder';
import { coerceSkills, detectSkillCategories, flattenSkills } from './skillsUtil';
import { isProfileGroundingV2Enabled } from '../../../electron/llm/profileGroundingV2';
import { extractJsonObject } from '../../../electron/services/meeting/generateStructured';
import { isIntelligenceFlagEnabled } from '../../../electron/intelligence/intelligenceFlags';
import {
  ContextNode,
  DocType,
  EmbeddingWithMetadata,
  IngestResult,
  KnowledgeDocument,
} from './types';

type GenerateContentFn = (contents: Array<{ text: string }>) => Promise<string>;
type EmbedFn = (text: string) => Promise<number[]>;
type EmbedWithMetadataFn = (text: string) => Promise<EmbeddingWithMetadata>;
type FastQueryEmbedder = {
  dimensions: number | null;
  space: string | null;
  embed: (text: string) => Promise<number[] | null>;
};

const MAX_REEMBED_PASSES = 5;
const QUERY_EMBED_BUDGET_MS = 1_200;
const MAX_CONTEXT_CHARS = 12_000;

// Models sometimes wrap the JSON in a code fence or add a note around it.
const safeParse = <T>(raw: string | null | undefined, fallback: T): T =>
  (extractJsonObject(raw ?? '') as T | null) ?? fallback;

const arrayOrEmpty = <T = any>(value: unknown): T[] => Array.isArray(value) ? value : [];

// What the model is asked to return. The app reads these names and no others
// (renderProfileSections), so a field missing here is a fact the answers never see.
const RESUME_SHAPE = `{
  "identity": {"name", "email", "phone", "location", "linkedin", "github", "website", "summary"},
  "skills": ["..."],
  "experience": [{"company", "role", "start_date", "end_date": "Present" for the current job, "bullets": ["..."]}],
  "projects": [{"name", "description", "technologies": ["..."], "highlights": ["..."], "url"}],
  "education": [{"degree", "field", "institution", "gpa", "start_date", "end_date"}],
  "achievements": [{"title", "description"}],
  "certifications": ["..."],
  "leadership": [{"title", "description"}]
}
Copy bullets and highlights word for word.`;
const JD_SHAPE = `{
  "title", "company", "location", "level", "employment_type",
  "description_summary": what the company does and what the role owns, in two or three sentences,
  "requirements": ["..."], "nice_to_haves": ["..."], "responsibilities": ["..."],
  "technologies": ["..."], "keywords": ["..."],
  "compensation_hint", "min_years_experience": a number
}`;

const normalizeResume = (value: any, rawText: string): any => {
  const resume = value && typeof value === 'object' ? { ...value } : {};
  resume.identity = resume.identity && typeof resume.identity === 'object'
    ? {
        name: '', email: '', phone: '', location: '', linkedin: '', github: '', website: '', summary: '',
        ...resume.identity,
      }
    : { name: '', email: '', phone: '', location: '', linkedin: '', github: '', website: '', summary: '' };
  resume.skills = coerceSkills(resume.skills);
  resume.skills_flat = flattenSkills(resume.skills);
  // A model can still answer with title/dates/highlights. Retrieval and profile
  // intelligence read role/start_date/bullets; without this mapping such a job
  // renders as a bare company name (2026-10-05 LangChain resume).
  resume.experience = arrayOrEmpty(resume.experience).map((entry: any) => {
    const [from, to] = typeof entry?.dates === 'string' ? entry.dates.split(/\s+(?:to|[-–—])\s+/) : [];
    const bullets = arrayOrEmpty(entry?.bullets);
    return {
      company: '', ...entry,
      role: entry?.role || entry?.title || '',
      start_date: entry?.start_date || from?.trim() || '',
      end_date: entry?.end_date ?? (to?.trim() || null),
      bullets: bullets.length ? bullets : arrayOrEmpty(entry?.highlights ?? entry?.responsibilities),
    };
  });
  resume.projects = arrayOrEmpty(resume.projects).map((entry: any) => ({
    name: '', description: '', url: '', ...entry,
    technologies: arrayOrEmpty(entry?.technologies),
    highlights: arrayOrEmpty(entry?.highlights),
  }));
  resume.education = arrayOrEmpty(resume.education);
  resume.achievements = arrayOrEmpty(resume.achievements);
  resume.certifications = arrayOrEmpty(resume.certifications);
  resume.leadership = arrayOrEmpty(resume.leadership);
  resume._schema_version = 2;
  resume._raw_text = rawText;
  return resume;
};

const normalizeJD = (value: any, rawText: string): any => {
  const jd = value && typeof value === 'object' ? { ...value } : {};
  for (const field of ['requirements', 'nice_to_haves', 'responsibilities', 'technologies', 'keywords']) {
    jd[field] = arrayOrEmpty(jd[field]);
  }
  jd.title = typeof jd.title === 'string' ? jd.title.trim() : '';
  jd.company = typeof jd.company === 'string' ? jd.company.trim() : '';
  jd.location = typeof jd.location === 'string' ? jd.location.trim() : '';
  jd._raw_text = rawText;
  return jd;
};

const resumeIsDegenerate = (resume: any): boolean => {
  const skills = flattenSkills(coerceSkills(resume?.skills));
  return skills.length === 0
    && arrayOrEmpty(resume?.experience).length === 0
    && arrayOrEmpty(resume?.projects).length === 0
    && arrayOrEmpty(resume?.education).length === 0
    && arrayOrEmpty(resume?.achievements).length === 0
    && arrayOrEmpty(resume?.certifications).length === 0
    && arrayOrEmpty(resume?.leadership).length === 0;
};

const jdIsDegenerate = (jd: any): boolean => {
  const title = String(jd?.title ?? '').trim();
  const emptyBody = arrayOrEmpty(jd?.requirements).length === 0
    && arrayOrEmpty(jd?.responsibilities).length === 0
    && arrayOrEmpty(jd?.technologies).length === 0
    && !String(jd?.description_summary ?? '').trim();
  return (!title || /^(?:unknown|untitled)(?:\s+role)?$/i.test(title)) && emptyBody;
};

const normalizeSpaceModel = (space: string): string => space.toLowerCase();
const isLocalSpace = (space: string): boolean => normalizeSpaceModel(space).startsWith('local:');

const tokens = (text: string): string[] =>
  (text.toLowerCase().match(/[a-z0-9][a-z0-9+#.-]{1,}/g) ?? [])
    .filter((token) => !['the', 'and', 'for', 'with', 'that', 'this', 'from', 'about', 'what', 'when', 'where'].includes(token));

const cosine = (a: number[], b: number[]): number => {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
};

const withBudget = async <T>(work: Promise<T>, fallback: T): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), QUERY_EMBED_BUDGET_MS); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const heuristicResume = (text: string): any => {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const name = lines.find((line) => /^[A-Za-z][A-Za-z .'’-]{2,60}$/.test(line)) ?? '';
  const skillLine = lines.find((line) => /^(?:skills?|technologies|tools)\s*:/i.test(line));
  const skills = skillLine
    ? skillLine.replace(/^[^:]+:/, '').split(/[,|;]/).map((item) => item.trim()).filter(Boolean)
    : [];
  return {
    identity: { name },
    skills: { languages: skills, frameworks: [], cloud: [], databases: [], ml: [], devops: [], tools: [] },
    experience: [], projects: [], education: [], achievements: [], certifications: [], leadership: [],
    _extraction_mode: 'heuristic',
    _raw_text: text,
  };
};

const heuristicJd = (text: string): any => {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return {
    title: lines[0] ?? '',
    company: '',
    requirements: lines.slice(1, 30),
    technologies: [], keywords: tokens(text).slice(0, 40),
    _extraction_mode: 'heuristic',
    _raw_text: text,
  };
};

function documentNodes(type: DocType, data: any, rawText: string): ContextNode[] {
  const source = type === DocType.RESUME ? 'RESUME' : 'JD';
  const nodes: ContextNode[] = [];
  const add = (category: string, title: string, value: unknown, tags: string[] = []) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (!text || text === '{}' || text === '[]' || text === 'null') return;
    nodes.push({ source_type: source, category, title, text_content: text, tags });
  };

  if (type === DocType.RESUME) {
    add('identity', 'Candidate identity', data.identity ?? {});
    for (const [group, values] of Object.entries(data.skills ?? {})) {
      if (Array.isArray(values) && values.length) add('skills', `Skills: ${group}`, values.join(', '), [group]);
    }
    for (const [index, item] of (Array.isArray(data.experience) ? data.experience : []).entries()) {
      add('experience', `${item.role ?? 'Role'} at ${item.company ?? 'Company'}`, item, ['experience', String(index)]);
    }
    for (const [index, item] of (Array.isArray(data.projects) ? data.projects : []).entries()) {
      add('project', String(item.name ?? item.title ?? `Project ${index + 1}`), item, ['project']);
    }
    for (const category of ['education', 'achievements', 'certifications', 'leadership']) {
      for (const [index, item] of (Array.isArray(data[category]) ? data[category] : []).entries()) {
        add(category, String(item?.name ?? item?.title ?? `${category} ${index + 1}`), item, [category]);
      }
    }
  } else {
    add('job_identity', `${data.title ?? 'Target role'}${data.company ? ` at ${data.company}` : ''}`, {
      title: data.title, company: data.company, location: data.location, level: data.level,
    });
    add('requirements', 'Job requirements', data.requirements ?? []);
    add('technologies', 'Job technologies', data.technologies ?? data.keywords ?? []);
    add('job_description', 'Job description', rawText.slice(0, MAX_CONTEXT_CHARS));
  }

  // A lossless fallback node ensures unusual résumé sections remain retrievable
  // even when the structured extractor does not have a dedicated field for them.
  add('source_document', type === DocType.RESUME ? 'Complete resume text' : 'Complete job description', rawText.slice(0, MAX_CONTEXT_CHARS));
  return nodes;
}

class LocalCompanyResearchEngine {
  public searchProvider: any = null;
  private readonly cache = new Map<string, any>();
  constructor(private readonly generate: () => GenerateContentFn | null) {}
  setSearchProvider(provider: any): void { this.searchProvider = provider; }
  getCachedDossier(company: string): any | null { return this.cache.get(company.trim().toLowerCase()) ?? null; }
  async researchCompany(company: string, context: unknown, force = false): Promise<any | null> {
    const key = company.trim().toLowerCase();
    if (!force && this.cache.has(key)) return this.cache.get(key);
    const fn = this.generate();
    if (!fn || !company.trim()) return null;
    const raw = await fn([{ text: `Research the company ${company}. Return a concise JSON dossier grounded in this job context: ${JSON.stringify(context)}` }]);
    const dossier = safeParse<any>(raw, null);
    if (dossier) this.cache.set(key, dossier);
    return dossier;
  }
}

class LocalNegotiationTracker {
  private active = false;
  private state: Record<string, unknown> = {};
  getState(): Record<string, unknown> { return { ...this.state }; }
  isActive(): boolean { return this.active; }
  reset(): void { this.active = false; this.state = {}; }
  feed(text: string): void {
    if (/salary|compensation|offer|base|equity/i.test(text)) {
      this.active = true;
      this.state = { lastSignal: text.slice(0, 500), updatedAt: Date.now() };
    }
  }
}

export class KnowledgeOrchestrator {
  public activeResume: KnowledgeDocument | null = null;
  public activeJD: KnowledgeDocument | null = null;
  public cachedNodes: ContextNode[] = [];
  public _processedResumeCache: any = null;
  public _reembedInFlight = false;
  public _indexSpace: string | undefined;

  public embedFn: EmbedFn | null = null;
  public embedQueryFn: EmbedFn | null = null;
  public embedWithMetadataFn: EmbedWithMetadataFn | null = null;
  public activeSpaceFn: (() => string | undefined) | null = null;
  public fastQueryEmbedFn: (() => FastQueryEmbedder) | null = null;

  private generateContentFn: GenerateContentFn | null = null;
  private liveCoachingContentFn: GenerateContentFn | null = null;
  private conversationContextProvider: (() => unknown) | null = null;
  private searchProviderResolver: (() => unknown) | null = null;
  private knowledgeMode = false;
  private knowledgeModeRequested = false;
  private recentIntentWasNegotiation = false;
  private nonCompTurnsSinceNegotiation = 0;
  private readonly ingestChains = new Map<string, Promise<unknown>>();
  private readonly ingestCounts = new Map<string, number>();
  private salaryEstimate: any = null;
  private negotiationScript: any = null;
  private coverLetter: any = null;
  private readonly companyResearch: LocalCompanyResearchEngine;
  private readonly negotiationTracker = new LocalNegotiationTracker();
  private readonly aotPipeline = {
    reset: (): void => {},
    runForJD: async (_jd: unknown): Promise<void> => {},
    isRunning: (): boolean => false,
  };

  constructor(public readonly db: KnowledgeDatabaseManager) {
    db.initializeSchema();
    this.companyResearch = new LocalCompanyResearchEngine(() => this.generateContentFn);
    this.refreshCache();
    // An uploaded resume is durable product state. A fresh app process must
    // restore profile retrieval instead of silently returning to generic mode.
    this.knowledgeModeRequested = Boolean(this.activeResume);
    this.knowledgeMode = this.knowledgeModeRequested;
  }

  setGenerateContentFn(fn: GenerateContentFn): void { this.generateContentFn = fn; }
  setLiveCoachingContentFn(fn: GenerateContentFn): void { this.liveCoachingContentFn = fn; }
  setEmbedFn(fn: EmbedFn): void { this.embedFn = fn; }
  setEmbedQueryFn(fn: EmbedFn): void { this.embedQueryFn = fn; }
  setEmbedWithMetadataFn(fn: EmbedWithMetadataFn): void { this.embedWithMetadataFn = fn; }
  setActiveSpaceFn(fn: () => string | undefined): void { this.activeSpaceFn = fn; }
  setFastQueryEmbedFn(fn: () => FastQueryEmbedder): void { this.fastQueryEmbedFn = fn; }
  setConversationContextProvider(fn: () => unknown): void { this.conversationContextProvider = fn; }
  setSearchProviderResolver(fn: () => unknown): void { this.searchProviderResolver = fn; }
  attachRoleInsight(_db: unknown): void {}

  setKnowledgeMode(enabled: boolean): void {
    this.knowledgeModeRequested = Boolean(enabled);
    this.knowledgeMode = this.knowledgeModeRequested && Boolean(this.activeResume);
  }
  isKnowledgeMode(): boolean { return this.knowledgeMode && Boolean(this.activeResume); }

  isIngesting(type: DocType | string): boolean {
    return (this.ingestCounts.get(String(type).toLowerCase()) ?? 0) > 0;
  }

  ingestDocument(filePath: string, type: DocType): Promise<IngestResult> {
    const key = String(type).toLowerCase();
    this.ingestCounts.set(key, (this.ingestCounts.get(key) ?? 0) + 1);
    const previous = this.ingestChains.get(key) ?? Promise.resolve();
    const run = previous.catch((): undefined => undefined).then(() => this.ingestDocumentNow(filePath, type));
    const tracked = run.finally(() => {
      const remaining = Math.max(0, (this.ingestCounts.get(key) ?? 1) - 1);
      if (remaining) this.ingestCounts.set(key, remaining); else this.ingestCounts.delete(key);
      if (this.ingestChains.get(key) === tracked) this.ingestChains.delete(key);
    });
    this.ingestChains.set(key, tracked);
    return tracked;
  }

  private async ingestDocumentNow(filePath: string, type: DocType): Promise<IngestResult> {
    try {
      const extracted = await extractSafeDocumentText(filePath);
      if (!this.generateContentFn) {
        return { success: false, error: 'Profile extraction model is not configured.' };
      }
      let structured: any;
      if (this.generateContentFn) {
        const shape = type === DocType.RESUME ? RESUME_SHAPE : JD_SHAPE;
        try {
          const label = type === DocType.RESUME ? 'resume' : 'job description';
          const raw = await this.generateContentFn([{ text: `Extract this ${label} into strict JSON of exactly this shape, leaving out what it does not say: ${shape} Do not invent facts.\n\n${extracted.content}` }]);
          structured = safeParse<any>(raw, null);
        } catch (error) {
          if (/^(?:off|false|0|disabled)$/i.test(process.env.PI_HEURISTIC_EXTRACTION ?? '')) throw error;
          console.warn('[KnowledgeOrchestrator] structured extraction unavailable; using local parser');
        }
      }
      if (!structured || typeof structured !== 'object') {
        structured = type === DocType.RESUME ? heuristicResumeExtract(extracted.content) : heuristicJDExtract(extracted.content);
      } else {
        structured._extraction_mode = 'llm';
        structured._raw_text = extracted.content;
      }

      if (type === DocType.RESUME) {
        structured = normalizeResume(structured, extracted.content);
        if (resumeIsDegenerate(structured)) structured = normalizeResume(heuristicResumeExtract(extracted.content), extracted.content);
      } else {
        structured = normalizeJD(structured, extracted.content);
        if (jdIsDegenerate(structured)) structured = normalizeJD(heuristicJDExtract(extracted.content), extracted.content);
      }

      let nodes = createDocumentNodes(structured, type, extracted.content);
      nodes = await this.embedNodes(nodes);

      let documentId = 0;
      this.db.getRawDb().transaction(() => {
        this.db.deleteDocumentsByType(type);
        documentId = this.db.saveDocument({
          type,
          filePath: extracted.filePath,
          fileName: extracted.fileName,
          rawText: extracted.content,
          structuredData: structured,
          contentHash: extracted.binarySha256,
        });
        this.db.saveNodes(nodes, documentId);
      })();

      if (type === DocType.RESUME && this.generateContentFn) {
        try {
          const starRaw = await this.generateContentFn([{
            text: `Generate grounded STAR (Situation, Task, Action, Result) stories from this resume. Return a JSON array and do not invent metrics.\n\n${extracted.content}`,
          }]);
          const stories = safeParse<any[]>(starRaw, []);
          if (Array.isArray(stories) && stories.length) {
            const storyNodes = await this.embedNodes(stories.map((story, index) => ({
              source_type: DocType.RESUME, category: 'star_story',
              title: `STAR story ${story.index ?? index + 1}`,
              text_content: String(story.full_narrative ?? JSON.stringify(story)),
              tags: ['star', 'interview'], metadata: story,
            })));
            this.db.saveNodes(storyNodes, documentId);
          }
        } catch (error) {
          console.warn('[KnowledgeOrchestrator] STAR generation skipped:', (error as Error)?.message);
        }
      }

      this.refreshCache();
      if (type === DocType.RESUME) {
        this.knowledgeModeRequested = true;
        this.knowledgeMode = true;
        void this.precomputeSalaryEstimate().catch((): undefined => undefined);
      } else {
        this.aotPipeline.reset();
        if (this.searchProviderResolver) {
          this.companyResearch.setSearchProvider(this.searchProviderResolver());
        }
        void this.aotPipeline.runForJD(structured);
      }
      return { success: true, documentId, nodeCount: this.cachedNodes.length };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async embedNodes(nodes: ContextNode[]): Promise<ContextNode[]> {
    if (!this.embedWithMetadataFn && !this.embedFn) return nodes;
    const initialSpace = this.activeSpaceFn?.();
    const out: ContextNode[] = [];
    for (const node of nodes) {
      try {
        if (this.embedWithMetadataFn) {
          const produced = await this.embedWithMetadataFn(node.text_content);
          if (Array.isArray(produced?.embedding) && produced.embedding.length && produced.space) {
            out.push({ ...node, embedding: produced.embedding, embedding_space: produced.space });
            this._indexSpace = produced.space;
            continue;
          }
        } else if (this.embedFn) {
          const embedding = await this.embedFn(node.text_content);
          if (Array.isArray(embedding) && embedding.length) {
            out.push({ ...node, embedding, embedding_space: initialSpace ?? `legacy:unknown:${embedding.length}` });
            continue;
          }
        }
      } catch { /* lexical node remains useful */ }
      out.push(node);
    }
    return out;
  }

  refreshCache(): void {
    // Written for the resume and job before this change.
    this.negotiationScript = null;
    this.coverLetter = null;
    this.activeResume = this.db.getDocumentByType(DocType.RESUME);
    this.activeJD = this.db.getDocumentByType(DocType.JD);
    if (this.activeResume?.structured_data) {
      const profile = this.activeResume.structured_data;
      if (Array.isArray(profile.skills) || profile._schema_version !== 2) {
        profile.skills = coerceSkills(profile.skills);
        profile.skills_flat = flattenSkills(profile.skills);
        profile._schema_version = 2;
        try { this.db.updateDocumentStructuredData?.(this.activeResume.id, profile); } catch { /* read-only test doubles */ }
      } else if (!Array.isArray(profile.skills_flat)) {
        profile.skills = coerceSkills(profile.skills);
        profile.skills_flat = flattenSkills(profile.skills);
      }
    }
    this.cachedNodes = this.db.getAllNodes();
    this._processedResumeCache = this.activeResume?.structured_data ?? null;
    void this.ensureEmbeddingSpace().catch((error) => {
      console.warn('[KnowledgeOrchestrator] embedding-space convergence failed:', (error as Error)?.message);
    });
  }

  private committedIndexSpace(): string | undefined {
    if (this._indexSpace) return this._indexSpace;
    const active = this.activeSpaceFn?.();
    if (active) return active;
    const counts = new Map<string, number>();
    for (const node of this.cachedNodes ?? []) {
      if (!node.embedding?.length || !node.embedding_space) continue;
      counts.set(node.embedding_space, (counts.get(node.embedding_space) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  }

  _spaceGatedNodes(): ContextNode[] {
    if (!this.activeSpaceFn && !this._indexSpace) return [...(this.cachedNodes ?? [])];
    const space = this.committedIndexSpace();
    if (!space) return [...(this.cachedNodes ?? [])].filter((node) => !node.embedding?.length);
    return [...(this.cachedNodes ?? [])].filter((node) => !node.embedding?.length || node.embedding_space === space);
  }

  _stampSpace(nodes: ContextNode[], space?: string): ContextNode[] {
    return nodes.map((node) => node.embedding?.length ? { ...node, embedding_space: space ?? node.embedding_space } : node);
  }

  async ensureEmbeddingSpace(): Promise<void> {
    if (this._reembedInFlight) return;
    const target = this.activeSpaceFn?.();
    if (!target || (!this.embedFn && !this.embedWithMetadataFn)) return;
    this._reembedInFlight = true;
    try {
      let converged = false;
      let fallbackSpace: string | null = null;
      for (let pass = 0; pass < MAX_REEMBED_PASSES; pass++) {
        const stale = this.db.getNodesNeedingReembed(target);
        if (!stale.length) { converged = true; break; }
        let progress = 0;
        for (const node of stale) {
          if (!node.id) continue;
          try {
            let embedding: number[] | null = null;
            let producedSpace = target;
            if (this.embedWithMetadataFn) {
              const produced = await this.embedWithMetadataFn(node.text_content);
              embedding = produced?.embedding ?? null;
              producedSpace = produced?.space ?? '';
              if (producedSpace && producedSpace !== target) fallbackSpace = producedSpace;
            } else if (this.embedFn) {
              embedding = await this.embedFn(node.text_content);
            }
            if (!Array.isArray(embedding) || !embedding.length || producedSpace !== target) continue;
            this.db.updateNodeEmbedding(node.id, embedding, target);
            progress++;
          } catch { /* leave stale for a later pass */ }
        }
        if (progress === 0) break;
      }
      converged = converged || this.db.getNodesNeedingReembed(target).length === 0;
      if (converged) {
        this._indexSpace = target;
        this.cachedNodes = this.db.getAllNodes();
        return;
      }

      const fast = this.fastQueryEmbedFn?.();
      const localSpace = fast?.space || (fallbackSpace && isLocalSpace(fallbackSpace) ? fallbackSpace : null);
      if (!fast?.embed || !fast.dimensions || !localSpace) {
        this.cachedNodes = this.db.getAllNodes();
        return;
      }

      // Cloud convergence failed. Build a complete local replacement first,
      // then commit it in one transaction so retrieval never observes a mixed corpus.
      const all = this.db.getAllNodes().filter((node) => Boolean(node.id && node.text_content));
      const replacements: Array<{ id: number; embedding: number[] }> = [];
      for (const node of all) {
        const embedding = await fast.embed(node.text_content);
        if (!Array.isArray(embedding) || embedding.length !== fast.dimensions) return;
        replacements.push({ id: node.id!, embedding });
      }
      this.db.getRawDb().transaction(() => {
        for (const replacement of replacements) {
          this.db.updateNodeEmbedding(replacement.id, replacement.embedding, localSpace);
        }
      })();
      this._indexSpace = localSpace;
      this.cachedNodes = this.db.getAllNodes();
    } finally {
      this._reembedInFlight = false;
    }
  }

  private cloudQueryEmbedder(rawEmbed: EmbedFn | null): EmbedFn {
    const QUERY_EMBED_BUDGET_MS = 300;
    if (!rawEmbed) return async () => [];
    return async (text: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          rawEmbed(text),
          new Promise<number[]>((resolve) => { timer = setTimeout(() => resolve([]), QUERY_EMBED_BUDGET_MS); }),
        ]);
      } catch { return []; }
      finally { if (timer) clearTimeout(timer); }
    };
  }

  // private resolveQueryEmbedder is intentionally public for diagnostic tests.
  resolveQueryEmbedder(): EmbedFn {
    const committed = this.committedIndexSpace();
    const fast = this.fastQueryEmbedFn?.();
    const embedded = (this.cachedNodes ?? []).find((node) => node.embedding?.length)?.embedding?.length;
    const fastComparable = Boolean(
      fast?.embed && fast.dimensions
      && (committed ? fast.space === committed : (!embedded || embedded === fast.dimensions)),
    );
    if (fastComparable && fast) {
      return async (text: string) => {
        const value = await withBudget(fast.embed(text), null);
        return Array.isArray(value) ? value : [];
      };
    }
    return this.cloudQueryEmbedder(this.embedQueryFn ?? this.embedFn);
  }

  async processQuestion(question: string): Promise<any> {
    const resume = this.activeResume?.structured_data ?? null;
    const jd = this.activeJD?.structured_data ?? null;
    if (!this.knowledgeModeRequested || (!resume && !jd)) return null;

    let conversationHint: any = {};
    try { conversationHint = this.conversationContextProvider?.() ?? {}; } catch { conversationHint = {}; }
    const intent = classifyIntentWithContext(question, {
      ...conversationHint,
      recentIntentWasNegotiation: this.recentIntentWasNegotiation && this.nonCompTurnsSinceNegotiation < 2,
      negotiationActive: this.negotiationTracker.isActive(),
    });
    console.log(`[KnowledgeOrchestrator] Intent classified: ${intent}`);
    if (isIntelligenceFlagEnabled('pronounRegexShadowObservation')) {
      const legacyResumeAllowed = !isGenericKnowledgeQuestion(question);
      const canonicalResumeAllowed = ['intro', 'profile_detail', 'behavioral', 'jd_fit'].includes(intent);
      console.log('[PronounRegexShadow]', {
        legacyResumeAllowed,
        canonicalResumeAllowed,
        answerType: `${intent}_answer`,
      });
    }
    const gapRelevantTypes = new Set(['jd_fit_answer', 'gap_analysis_answer', 'behavioral_interview_answer']);
    void gapRelevantTypes;
    if (intent === 'negotiation') {
      this.recentIntentWasNegotiation = true;
      this.nonCompTurnsSinceNegotiation = 0;
      return { systemPromptInjection: '', contextBlock: '', liveNegotiationResponse: undefined };
    }
    if (this.recentIntentWasNegotiation && intent !== 'general') this.nonCompTurnsSinceNegotiation++;
    if (this.nonCompTurnsSinceNegotiation >= 2) this.recentIntentWasNegotiation = false;

    if (isGenericKnowledgeQuestion(question) || intent === 'technical' || intent === 'coding') return null;

    const intro = intent === 'intro';
    const queryTerms = new Set(tokens(question));
    const nodes = this._spaceGatedNodes();
    let queryEmbedding: number[] = [];
    if (nodes.some((node) => node.embedding?.length)) {
      try { queryEmbedding = await this.resolveQueryEmbedder()(question); } catch { queryEmbedding = []; }
    }
    const ranked = nodes.map((node) => {
      const hay = `${node.title} ${node.text_content} ${(node.tags ?? []).join(' ')}`.toLowerCase();
      let lexical = 0;
      for (const term of queryTerms) if (hay.includes(term)) lexical++;
      const semantic = node.embedding && queryEmbedding.length === node.embedding.length
        ? cosine(queryEmbedding, node.embedding) : 0;
      return { node, score: lexical * 2 + semantic };
    }).sort((a, b) => b.score - a.score);
    const relevant = ranked.filter((item, index) => item.score > 0 || index < 4).slice(0, 12);
    // A direct project, employer, skill, or education name is profile recall even
    // when the question does not contain an explicit "my/your" pronoun.
    const hasDirectProfileMatch = ranked.some((item) => item.score >= 2);
    const profileContext = relevant.map(({ node }) =>
      `[${node.source_type}/${node.category}] ${node.title}\n${node.text_content}`,
    ).join('\n\n').slice(0, MAX_CONTEXT_CHARS);
    const structuredText = JSON.stringify(resume ?? {}).toLowerCase();
    const jdText = JSON.stringify(jd ?? {}).toLowerCase();
    const directResumeMatch = [...queryTerms].some((term) => term.length >= 3 && structuredText.includes(term));
    const directJDMatch = [...queryTerms].some((term) => term.length >= 3 && jdText.includes(term));
    const categoryHints = detectCategoryHints(question);
    const skillCategories = detectSkillCategories(question);
    const profileDirected = intro || intent === 'profile_detail' || intent === 'behavioral' || intent === 'jd_fit'
      || categoryHints.length > 0 || directResumeMatch;
    const candidateFit = intent === 'jd_fit' && /\b(?:why should (?:we|they) hire|make (?:your|my) case|right fit|good fit)\b/i.test(question);
    const explicitJobQuestion = /\b(?:job|jd|this role|target role|requirements?|company)\b/i.test(question)
      || (intent === 'jd_fit' && !candidateFit);
    const wantsJD = explicitJobQuestion || (!resume && Boolean(jd));

    let contextBlock = '';
    let systemPromptInjection = 'Answer as the candidate in natural first person. Use only facts in the supplied candidate context. Never invent employers, dates, projects, metrics, or skills. If a requested fact is absent, say so plainly.';
    if (resume && candidateFit) {
      contextBlock = this.buildStructuredCategoryBlock(resume, ['experience', 'achievement'], []);
    } else if (resume && categoryHints.length && intent !== 'jd_fit') {
      contextBlock = this.buildStructuredCategoryBlock(resume, categoryHints, skillCategories);
    } else if (isProfileGroundingV2Enabled() && (profileDirected || wantsJD || intent === 'general')) {
      const built = buildGroundingBlock(profileDirected || intent === 'general' ? this.activeResume : null, wantsJD ? this.activeJD : null);
      contextBlock = built.block;
      if (intent === 'general') systemPromptInjection = '';
    } else {
      contextBlock = profileContext
        ? `<candidate_profile_context trust="user_uploaded" no_fabrication="true">\n${profileContext}\n</candidate_profile_context>`
        : (resume ? buildCandidateProfileBlock(this.activeResume) : buildTargetJobBlock(this.activeJD));
    }

    if (!contextBlock && resume && profileDirected) contextBlock = buildCandidateProfileBlock(this.activeResume);
    if (!contextBlock && jd && wantsJD) contextBlock = buildTargetJobBlock(this.activeJD);
    return {
      isIntroQuestion: intro,
      isBareGreeting: /^\s*(?:hi|hello|hey)\s*[!.]?\s*$/i.test(question),
      introResponse: intro && resume ? this.buildIntro(resume) : undefined,
      factualRecall: Boolean(contextBlock) && (profileDirected || wantsJD || hasDirectProfileMatch || intent === 'general'),
      systemPromptInjection,
      contextBlock,
    };
  }

  private async researchCompanyWithBudget(company: string, context: unknown): Promise<any | null> {
    const researchPromise = this.companyResearch.researchCompany(company, context);
    return Promise.race([
      researchPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_500)),
    ]);
  }

  private buildStructuredCategoryBlock(resume: any, hints: string[], skillCategories: string[]): string {
    const blocks: string[] = [];
    const add = (tag: string, value: unknown) => {
      if (!value || (Array.isArray(value) && value.length === 0)) return;
      blocks.push(`<${tag}>\n${JSON.stringify(value)}\n</${tag}>`);
    };
    if (hints.includes('identity')) add('candidate_identity', resume.identity);
    if (hints.includes('project')) add('candidate_projects', resume.projects);
    if (hints.includes('experience')) add('candidate_experience', resume.experience);
    if (hints.includes('education')) add('candidate_education', resume.education);
    if (hints.includes('achievement')) add('candidate_achievements', resume.achievements);
    if (hints.includes('certification')) add('candidate_certifications', resume.certifications);
    if (hints.includes('leadership')) add('candidate_leadership', resume.leadership);
    if (hints.includes('skills')) {
      const skills = coerceSkills(resume.skills);
      const categories = skillCategories.length ? skillCategories : Object.keys(skills);
      const lines = categories
        .map((category) => `${category}: ${((skills as any)[category] ?? []).join(', ')}`)
        .filter((line) => !line.endsWith(': '));
      add('candidate_skills', lines.join('\n'));
    }
    if (!blocks.length) return '';
    const rules = `<grounding_rules>\nThis is the USER'S OWN data. NEVER reply that you lack access when a fact is present. Do not invent facts.\n</grounding_rules>`;
    return `${rules}\n<candidate_profile>\n${blocks.join('\n')}\n</candidate_profile>`;
  }

  private buildIntro(resume: any): string {
    const name = String(resume?.identity?.name ?? '').trim();
    const latest = Array.isArray(resume?.experience) ? resume.experience[0] : null;
    const skills = Object.values(resume?.skills ?? {}).flatMap((value) => Array.isArray(value) ? value : []).slice(0, 4);
    const parts = [
      name ? `I'm ${name}.` : '',
      latest?.role ? `I'm a ${latest.role}${latest.company ? ` with experience at ${latest.company}` : ''}.` : '',
      skills.length ? `My background includes ${skills.join(', ')}.` : '',
    ].filter(Boolean);
    return parts.join(' ') || 'I can answer from the resume you uploaded.';
  }

  getStatus(): any {
    const resume = this.activeResume?.structured_data;
    const latest = Array.isArray(resume?.experience) ? resume.experience[0] : null;
    return {
      hasResume: Boolean(this.activeResume),
      hasActiveJD: Boolean(this.activeJD),
      activeMode: this.isKnowledgeMode(),
      resumeSummary: resume ? {
        name: resume.identity?.name,
        role: latest?.role,
        totalExperienceYears: resume.total_experience_years,
      } : null,
    };
  }

  getProfileData(): any {
    const resume = this.activeResume?.structured_data ?? null;
    const jd = this.activeJD?.structured_data ?? null;
    if (!resume && !jd) return null;
    const experience = arrayOrEmpty(resume?.experience);
    const projects = arrayOrEmpty(resume?.projects);
    const education = arrayOrEmpty(resume?.education);
    return {
      ...(resume ?? {}),
      hasResume: Boolean(this.activeResume),
      hasActiveJD: Boolean(this.activeJD),
      activeResume: resume,
      activeJD: jd,
      skills: resume?.skills ?? coerceSkills(undefined),
      skillsFlat: resume ? flattenSkills(resume.skills) : [],
      experience,
      projects,
      education,
      experienceCount: experience.length,
      projectCount: projects.length,
      educationCount: education.length,
      nodeCount: this.cachedNodes.length,
      structured_data: resume,
      nodes: this.cachedNodes.map(({ embedding: _embedding, ...node }) => node),
      salaryEstimate: this.getResumeSalaryEstimate(),
    };
  }

  deleteDocumentsByType(type: DocType): void {
    this.db.deleteDocumentsByType(type);
    if (type === DocType.RESUME) {
      this.db.deleteSalaryEstimate();
      this.salaryEstimate = null;
      this.knowledgeMode = false;
    }
    this.refreshCache();
  }

  private resumeCacheKey(): string | null {
    const resume = this.activeResume?.structured_data;
    if (!resume) return null;
    const exp = Array.isArray(resume.experience) ? resume.experience[0] : null;
    const key = [resume.identity?.name, exp?.role, exp?.company].map((value) => String(value ?? '').trim()).join('|');
    return key.replace(/\|/g, '') ? key : null;
  }

  private async precomputeSalaryEstimate(): Promise<void> {
    if (!this.generateContentFn) return;
    const cacheKey = this.resumeCacheKey();
    if (!cacheKey) return;
    const raw = await this.generateContentFn([{
      text: `Estimate a conservative salary or compensation range from this resume only. Return JSON with role, location, currency, min, max, confidence and justification_factors.\n${JSON.stringify(this.activeResume?.structured_data)}`,
    }]);
    const estimate = safeParse<any>(raw, null);
    if (!estimate || !Number.isFinite(Number(estimate.min)) || !Number.isFinite(Number(estimate.max))) return;
    this.salaryEstimate = estimate;
    this.db.saveSalaryEstimate(cacheKey, estimate);
  }

  getResumeSalaryEstimate(): any | null {
    if (this.salaryEstimate) return this.salaryEstimate;
    const currentKey = this.resumeCacheKey();
    if (!currentKey) return null;
    const stored = this.db.getSalaryEstimate();
    if (!stored || stored.cacheKey !== currentKey) return null;
    this.salaryEstimate = stored.estimate;
    return this.salaryEstimate;
  }

  getCompanyResearchEngine(): LocalCompanyResearchEngine {
    if (this.searchProviderResolver) this.companyResearch.setSearchProvider(this.searchProviderResolver());
    return this.companyResearch;
  }
  getNegotiationTracker(): LocalNegotiationTracker { return this.negotiationTracker; }
  resetNegotiationSession(): void { this.negotiationTracker.reset(); }
  feedInterviewerUtterance(text: string): void { this.negotiationTracker.feed(text); }
  feedForDepthScoring(_text: string): void {}
  getAOTPipeline(): { isRunning: () => boolean } { return this.aotPipeline; }
  getRoleInsightService(): null { return null; }
  getNegotiationScript(): any { return this.negotiationScript; }
  getCoverLetter(): any { return this.coverLetter; }

  async generateNegotiationScriptOnDemand(): Promise<any> {
    if (!this.generateContentFn || !this.activeResume) return null;
    const raw = await this.generateContentFn([{ text: `Create a factual negotiation script from this candidate profile and job description. Do not invent numbers.\nResume: ${JSON.stringify(this.activeResume.structured_data)}\nJob: ${JSON.stringify(this.activeJD?.structured_data ?? {})}` }]);
    this.negotiationScript = safeParse<any>(raw, raw);
    return this.negotiationScript;
  }

  async generateCoverLetterOnDemand(): Promise<any> {
    if (!this.generateContentFn || !this.activeResume) return null;
    this.coverLetter = await this.generateContentFn([{ text: `Write a concise cover letter using only these facts.\nResume: ${JSON.stringify(this.activeResume.structured_data)}\nJob: ${JSON.stringify(this.activeJD?.structured_data ?? {})}` }]);
    return this.coverLetter;
  }
}
