import { coerceSkills, SKILL_CATEGORIES } from './skillsUtil';
import { ContextNode, DocType } from './types';

const json = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value);

export const createDocumentNodes = (structured: any, type: DocType, rawText = ''): ContextNode[] => {
  const source = type;
  const nodes: ContextNode[] = [];
  const add = (category: string, title: string, value: unknown, tags: string[] = []) => {
    const text = json(value);
    if (!text || text === '{}' || text === '[]' || text === 'null') return;
    nodes.push({ source_type: source, category, title, text_content: text, tags });
  };

  if (type === DocType.RESUME) {
    add('identity', 'Candidate identity', structured?.identity ?? {});
    const skills = coerceSkills(structured?.skills);
    for (const category of SKILL_CATEGORIES) {
      if (skills[category].length) {
        add(`skills_${category}`, `${category} skills`, skills[category].join(', '), ['skills', category]);
      }
    }
    const groups: Array<[string, string, any[]]> = [
      ['experience', 'Experience', structured?.experience],
      ['project', 'Project', structured?.projects],
      ['education', 'Education', structured?.education],
      ['achievement', 'Achievement', structured?.achievements],
      ['certification', 'Certification', structured?.certifications],
      ['leadership', 'Leadership', structured?.leadership],
    ];
    for (const [category, fallback, items] of groups) {
      for (const [index, item] of (Array.isArray(items) ? items : []).entries()) {
        add(category, String(item?.name ?? item?.title ?? item?.role ?? `${fallback} ${index + 1}`), item, [category]);
      }
    }
  } else {
    add('job_identity', 'Target job', {
      title: structured?.title, company: structured?.company, location: structured?.location,
      level: structured?.level, employment_type: structured?.employment_type,
    });
    add('requirements', 'Job requirements', structured?.requirements ?? []);
    add('responsibilities', 'Job responsibilities', structured?.responsibilities ?? []);
    add('technologies', 'Job technologies', structured?.technologies ?? []);
  }
  if (rawText.trim()) add('source_document', type === DocType.RESUME ? 'Complete resume text' : 'Complete job description', rawText.slice(0, 24_000));
  return nodes;
};
