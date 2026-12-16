import { computeTotalExperience } from './PostProcessor';
import { flattenSkills } from './skillsUtil';

const INTRO_PATTERNS = [
  'tell me about yourself',
  'tell us a little about yourself',
  'introduce yourself',
  'introducing yourself',
  'self-introduction',
  'brief introduction of yourself',
  'brief self-intro',
  'who are you',
];

export const isIntroQuestion = (question: string): boolean =>
  INTRO_PATTERNS.some((pattern) => String(question ?? '').toLowerCase().includes(pattern));

export async function generateCandidateIntro(
  resume: any,
  generateContent?: (contents: Array<{ text: string }>) => Promise<string>,
): Promise<string> {
  const name = String(resume?.identity?.name ?? '').trim();
  const first = name.split(/\s+/)[0] || 'there';
  const totalExperienceYears = computeTotalExperience(resume);
  const latest = Array.isArray(resume?.experience) ? resume.experience[0] : null;
  const skills = flattenSkills(resume?.skills).slice(0, 5);
  const prompt = `Write a concise, natural first-person interview introduction.

Candidate background:
- Name: ${name}
- Current/recent role: ${latest?.role ?? ''}${latest?.company ? ` at ${latest.company}` : ''}${totalExperienceYears > 0 ? `\n- Total years of professional experience: ${totalExperienceYears}` : ''}
- Skills: ${skills.join(', ')}

RULES:
- OPEN WITH THE CANDIDATE'S NAME. This is a self-INTRODUCTION; omitting the name is wrong.
- STATE THE EXACT YEARS OF EXPERIENCE when provided; never replace it with vague wording such as "the last few years".
- Use only the supplied facts and do not invent metrics.
- Good opening: "I'm [Name], and..."`;
  if (generateContent) {
    try {
      const answer = String(await generateContent([{ text: prompt }])).trim();
      if (answer) return answer;
    } catch { /* deterministic fallback below */ }
  }
  const details = [
    latest?.role ? `I work as ${latest.role}${latest.company ? ` at ${latest.company}` : ''}` : '',
    totalExperienceYears > 0 ? `I have ${totalExperienceYears} years of professional experience` : '',
    skills.length ? `my background includes ${skills.join(', ')}` : '',
  ].filter(Boolean);
  return `I'm ${first}${details.length ? `, and ${details.join('. ')}` : ''}.`;
}
