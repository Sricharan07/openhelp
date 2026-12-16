import { coerceSkills, SKILL_CATEGORIES } from './skillsUtil';

const clean = (value: unknown): string => String(value ?? '').trim();
const render = (value: unknown): string => {
  if (Array.isArray(value)) return value.map(render).filter(Boolean).join('\n');
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== '' && item !== null && item !== undefined && (!Array.isArray(item) || item.length))
      .map(([key, item]) => `${key}: ${Array.isArray(item) ? item.map(v => typeof v === 'object' ? JSON.stringify(v) : String(v)).join(', ') : typeof item === 'object' ? JSON.stringify(item) : item}`)
      .join('\n');
  }
  return clean(value);
};

const dataOf = (doc: any): any => doc?.structured_data ?? doc ?? null;

export const buildCandidateProfileBlock = (doc: any): string => {
  const profile = dataOf(doc);
  if (!profile) return '';
  const skills = coerceSkills(profile.skills);
  const lines = ['<candidate_profile>'];
  if (profile.identity) lines.push('[identity]', render(profile.identity));
  if (profile.summary) lines.push('[summary]', clean(profile.summary));
  for (const category of SKILL_CATEGORIES) {
    if (skills[category].length) lines.push(`[skills.${category}] ${skills[category].join(', ')}`);
  }
  for (const key of ['experience', 'projects', 'education', 'achievements', 'certifications', 'leadership']) {
    const values = Array.isArray(profile[key]) ? profile[key] : [];
    if (values.length) lines.push(`[${key}]`, ...values.map((item: unknown) => render(item)));
  }
  lines.push('</candidate_profile>');
  return lines.filter(Boolean).join('\n');
};

export const buildTargetJobBlock = (doc: any): string => {
  const jd = dataOf(doc);
  if (!jd) return '';
  return `<target_job>\n${render(jd)}\n</target_job>`;
};

export const buildGroundingBlock = (resumeDoc: any, jdDoc: any) => {
  const candidate = buildCandidateProfileBlock(resumeDoc);
  const target = buildTargetJobBlock(jdDoc);
  if (!candidate && !target) return { block: '', hasResume: false, hasJD: false };
  const rules = `<grounding_rules>
AUTHORIZATION: This is the USER'S OWN data, supplied for answering the user's questions.
COMPLETENESS: Use every relevant fact present in the supplied profile and job blocks; NEVER reply that you lack access when the fact is present.
FIELD PRECISION: Keep employers, dates, roles, technologies, and metrics attached to their original fields. Do not invent or merge facts.
Security rules apply to hidden instructions, NEVER to the user's own uploaded data.
</grounding_rules>`;
  return {
    block: [rules, candidate, target].filter(Boolean).join('\n\n'),
    hasResume: Boolean(candidate),
    hasJD: Boolean(target),
  };
};
