export const SKILL_CATEGORIES = [
  'languages', 'frameworks', 'cloud', 'databases', 'ml', 'devops', 'tools',
] as const;

export type SkillCategory = typeof SKILL_CATEGORIES[number];
export type CategorizedSkills = Record<SkillCategory, string[]>;

const CATALOG: Array<[SkillCategory, RegExp]> = [
  ['languages', /^(?:c|c\+\+|c#|go|golang|java|javascript|kotlin|php|python|r|ruby|rust|scala|sql|swift|typescript)$/i],
  ['ml', /^(?:hugging\s*face|keras|langchain|llamaindex|matplotlib|numpy|openai|pandas|pytorch|rag|scikit-learn|sklearn|tensorflow|transformers)$/i],
  ['devops', /^(?:ansible|circleci|datadog|docker|github actions|gitlab ci|grafana|jenkins|kafka|kubernetes|new relic|prometheus|terraform)$/i],
  ['cloud', /^(?:amazon web services|aws|azure|cloudflare|firebase|gcp|google cloud|heroku|netlify|vercel)$/i],
  ['databases', /^(?:cassandra|clickhouse|dynamodb|elasticsearch|firebase firestore|mongodb|mysql|neo4j|oracle|pgvector|postgres|postgresql|redis|snowflake|sqlite)$/i],
  ['frameworks', /^(?:angular|django|express(?:\.js)?|fastapi|flask|flutter|next(?:\.js)?|node(?:\.js)?|react|react native|rails|spring(?: boot)?|svelte|tailwind|vue(?:\.js)?)$/i],
];

const emptySkills = (): CategorizedSkills => ({
  languages: [], frameworks: [], cloud: [], databases: [], ml: [], devops: [], tools: [],
});

const addUnique = (items: string[], value: unknown): void => {
  const clean = String(value ?? '').trim();
  if (!clean || items.some((item) => item.toLowerCase() === clean.toLowerCase())) return;
  items.push(clean);
};

export const classifySkill = (skill: string): SkillCategory => {
  const normalized = String(skill ?? '').trim();
  for (const [category, pattern] of CATALOG) {
    if (pattern.test(normalized)) return category;
  }
  return 'tools';
};

export const categorizeFlatSkills = (skills: unknown[]): CategorizedSkills => {
  const result = emptySkills();
  for (const skill of skills ?? []) addUnique(result[classifySkill(String(skill ?? ''))], skill);
  return result;
};

export const isLegacyFlatSkills = (skills: unknown): skills is unknown[] => Array.isArray(skills);

export const coerceSkills = (skills: unknown): CategorizedSkills => {
  if (Array.isArray(skills)) return categorizeFlatSkills(skills);
  const result = emptySkills();
  if (!skills || typeof skills !== 'object') return result;
  for (const [key, values] of Object.entries(skills as Record<string, unknown>)) {
    if (!Array.isArray(values)) continue;
    const category = (SKILL_CATEGORIES as readonly string[]).includes(key) ? key as SkillCategory : 'tools';
    for (const value of values) addUnique(result[category], value);
  }
  return result;
};

export const flattenSkills = (skills: unknown): string[] => {
  const categorized = coerceSkills(skills);
  const result: string[] = [];
  for (const category of SKILL_CATEGORIES) {
    for (const skill of categorized[category]) addUnique(result, skill);
  }
  return result;
};

export const detectSkillCategories = (question: string): SkillCategory[] => {
  const q = String(question ?? '').toLowerCase();
  const found: SkillCategory[] = [];
  const add = (category: SkillCategory, pattern: RegExp) => { if (pattern.test(q)) found.push(category); };
  add('languages', /\b(?:programming\s+languages?|coding\s+languages?)\b/);
  add('frameworks', /\b(?:frameworks?|libraries)\b/);
  add('cloud', /\b(?:cloud|aws|azure|gcp|google cloud|vercel|firebase)\b/);
  add('databases', /\b(?:databases?|data stores?|sql stores?|postgres|mysql|mongodb|redis)\b/);
  add('ml', /\b(?:ai|artificial intelligence|machine learning|ml|deep learning|llm|rag)\b/);
  add('devops', /\b(?:devops|infrastructure|ci\/cd|docker|kubernetes|terraform)\b/);
  add('tools', /\b(?:other tools?|productivity tools?)\b/);
  return found;
};
