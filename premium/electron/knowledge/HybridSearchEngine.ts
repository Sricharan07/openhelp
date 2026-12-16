import { detectSkillCategories } from './skillsUtil';
import { isSemanticAdmissionGateEnabled, resolveSemanticFloor } from '../../../electron/llm/semanticAdmissionGate';

export const detectCategoryHints = (question: string): string[] => {
  const q = String(question ?? '').toLowerCase();
  const hints: string[] = [];
  const add = (value: string, re: RegExp) => { if (re.test(q) && !hints.includes(value)) hints.push(value); };
  add('identity', /\b(?:name|who am i|about myself|introduce myself)\b/);
  add('project', /\bprojects?\b/);
  add('experience', /\b(?:experience|expertise|worked|work history|employment|career|internship|intern|how would you)\b/);
  add('education', /\b(?:education|school|college|university|degree|stud(?:y|ied))\b/);
  add('achievement', /\b(?:achievements?|awards?|patents?)\b/);
  add('certification', /\b(?:certifications?|certified|licenses?)\b/);
  add('leadership', /\b(?:leadership|managed|mentored|led)\b/);
  if (/\bskills?\b/.test(q) || detectSkillCategories(q).length) hints.push('skills');
  return hints;
};

const cosineSimilarity = (a: number[], b: number[]): number => {
  if (!a?.length || a.length !== b?.length) return 0;
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return aa > 0 && bb > 0 ? dot / Math.sqrt(aa * bb) : 0;
};

export const getRelevantNodes = async (
  question: string,
  nodes: any[],
  embedQuery: (text: string) => Promise<number[]>,
  options: { embeddingSpaceKey?: string | null; limit?: number } = {},
): Promise<any[]> => {
  let query: number[] = [];
  try { query = await embedQuery(question); } catch { query = []; }
  const floor = resolveSemanticFloor(options.embeddingSpaceKey);
  const enforced = isSemanticAdmissionGateEnabled() && floor !== null;
  const terms = new Set(question.toLowerCase().match(/[a-z0-9+#.]{2,}/g) ?? []);
  const candidates = (nodes ?? []).map((node) => {
    const cosine = cosineSimilarity(query, node.embedding ?? []);
    const hay = `${node.title ?? ''} ${node.text_content ?? ''} ${(node.tags ?? []).join(' ')}`.toLowerCase();
    let lexical = 0;
    for (const term of terms) if (hay.includes(term)) lexical = Math.max(lexical, 0.2);
    const durationBoost = Number(node.duration_months ?? 0) >= 12 ? 0.1 : 0;
    const recencyBoost = node.end_date == null ? 0.1 : 0;
    const boostSum = lexical + durationBoost + recencyBoost;
    const score = 0.6 * cosine + boostSum;
    const admitted = enforced ? cosine >= (floor as number) : score > 0.55;
    return { node, cosine, boostSum, score, admitted };
  });
  console.log('[SemanticAdmission] ' + JSON.stringify({
    spaceKey: options.embeddingSpaceKey ?? null,
    enforced,
    floor,
    candidateCount: candidates.length,
    candidates: candidates.map(({ node, cosine, boostSum, admitted }) => ({ id: node.id, cosine, boostSum, admitted })),
  }));
  return candidates.filter((item) => item.admitted).sort((a, b) => b.score - a.score)
    .slice(0, options.limit ?? 12).map((item) => ({ ...item.node, score: item.score }));
};

export class HybridSearchEngine {
  constructor(private readonly nodes: any[] = []) {}
  search(question: string): any[] {
    const terms = new Set((question.toLowerCase().match(/[a-z0-9+#.]{2,}/g) ?? []));
    return this.nodes.map((node) => {
      const text = `${node.title ?? ''} ${node.text_content ?? ''}`.toLowerCase();
      let score = 0;
      for (const term of terms) if (text.includes(term)) score++;
      return { ...node, score };
    }).sort((a, b) => b.score - a.score);
  }
}
