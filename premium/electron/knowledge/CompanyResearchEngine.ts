type GenerateContentFn = (contents: Array<{ text: string }>) => Promise<string>;

const parseJson = (raw: string): any => {
  try { return JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
  catch { return null; }
};

export class CompanyResearchEngine {
  public searchProvider: any = null;
  private generateContentFn: GenerateContentFn | null = null;

  constructor(private readonly db: any) {}

  setGenerateContentFn(fn: GenerateContentFn): void { this.generateContentFn = fn; }
  setSearchProvider(provider: any): void { this.searchProvider = provider ?? null; }

  getCachedDossier(company: string): any | null {
    return this.db?.getDossier?.(company)?.dossier ?? null;
  }

  async researchCompany(company: string, context: unknown, force = false): Promise<any | null> {
    const cached = this.db?.getDossier?.(company) ?? null;
    const stale = cached ? Boolean(this.db?.isDossierStale?.(company)) : true;
    if (!force && cached && !stale && !(cached.dossier?.degraded && this.searchProvider)) return cached.dossier;

    const sources: any[] = [];
    if (this.searchProvider) {
      const queries = [`${company} company overview`, `${company} hiring interview culture`];
      for (const query of queries) {
        try {
          const result = await this.searchProvider.search(query);
          if (Array.isArray(result)) sources.push(...result);
          else if (result) sources.push(result);
        } catch { /* a provider failure degrades to grounded LLM synthesis */ }
      }
    }
    if (!this.generateContentFn || !company.trim()) return cached?.dossier ?? null;
    const raw = await this.generateContentFn([{
      text: `Return a concise JSON company dossier for ${company}. Use only the supplied search material and job context.\nSearch: ${JSON.stringify(sources)}\nJob: ${JSON.stringify(context)}`,
    }]);
    const dossier = parseJson(raw);
    if (!dossier) return cached?.dossier ?? null;
    dossier.degraded = sources.length === 0;
    this.db?.saveDossier?.(company, dossier, sources);
    return dossier;
  }
}
