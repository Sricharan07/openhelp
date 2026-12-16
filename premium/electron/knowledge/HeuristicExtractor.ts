import { categorizeFlatSkills, coerceSkills, flattenSkills } from './skillsUtil';

const SECTION_RE = /^(?:(?:professional|work|clinical|relevant)\s+)?(?:summary|profile|skills|technical skills|core skills|experience|employment|projects?|education|achievements?|awards?|certifications?|leadership)$/i;
const sectionName = (line: string): string | null => {
  const clean = line.replace(/[*_:]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (/skills$/.test(clean)) return 'skills';
  if (/experience$|employment$/.test(clean)) return 'experience';
  if (/^projects?$/.test(clean)) return 'projects';
  if (clean === 'education') return 'education';
  if (/achievement|award/.test(clean)) return 'achievements';
  if (/certification/.test(clean)) return 'certifications';
  if (/leadership/.test(clean)) return 'leadership';
  if (/summary|profile/.test(clean)) return 'summary';
  return null;
};

const cleanLine = (line: string): string => line.replace(/^\s*[-•▪·●]\s*/, '').replace(/\*+/g, '').trim();
const isDivider = (line: string): boolean => /^[\s─—_=*-]{3,}$/.test(line);
const roleLike = (line: string): boolean => /\b(?:analyst|architect|assistant|coordinator|consultant|cto|developer|director|engineer|founder|head of|intern|manager|nurse|officer|president|researcher|scientist|specialist|teacher|vp)\b/i.test(line);
const institutionLike = (line: string): boolean => /\b(?:college|university|institute|school|academy)\b/i.test(line);
const degreeLike = (line: string): boolean => /\b(?:associate|bachelor|master|doctor|ph\.?d|b\.?s\.?|b\.?tech|bba|bsn|mba|m\.?s\.?)\b/i.test(line);
const locationLike = (line: string): boolean => !/[—–|]/.test(line)
  && (/(?:^|,)\s*[A-Z]{2}\s*$/.test(line) || /^\s*(?:remote|[A-Za-z ]+,\s*(?:india|united states))\s*$/i.test(line));
const dateLike = (line: string): boolean => /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|present|current|\d{4}|\d{1,2}\/\d{4})\b/i.test(line);

const MONTHS: Record<string, string> = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
const dates = (line: string): { start_date: string; end_date: string | null } => {
  const values: string[] = [];
  const re = /(?:(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{4})|(\d{1,2})\/(\d{4})|(\d{4})(?:-(\d{2}))?|present|current)/ig;
  for (const m of line.matchAll(re)) {
    const raw = m[0].toLowerCase();
    if (raw === 'present' || raw === 'current') values.push('present');
    else if (m[1] && m[2]) values.push(`${m[2]}-${MONTHS[m[1].slice(0, 3).toLowerCase()]}`);
    else if (m[3] && m[4]) values.push(`${m[4]}-${String(m[3]).padStart(2, '0')}`);
    else if (m[5]) values.push(m[6] ? `${m[5]}-${m[6]}` : m[5]);
  }
  return { start_date: values[0] ?? '', end_date: !values[1] || values[1] === 'present' ? null : values[1] };
};

const splitSections = (text: string): { header: string[]; sections: Record<string, string[]> } => {
  const sections: Record<string, string[]> = {};
  const header: string[] = [];
  let current = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || isDivider(line)) continue;
    const named = SECTION_RE.test(line.replace(/[*_:]+/g, ' ').trim()) ? sectionName(line) : null;
    if (named) { current = named; sections[current] ??= []; continue; }
    (current ? (sections[current] ??= []) : header).push(line);
  }
  return { header, sections };
};

const splitSkills = (lines: string[]): string[] => {
  const values: string[] = [];
  for (const raw of lines) {
    let line = cleanLine(raw).replace(/[▪•·●]/g, ',');
    const label = /^([A-Za-z /&-]{2,25})(?::|\s{2,})(.*)$/.exec(line);
    if (label && /language|framework|cloud|database|infrastructure|devops|tool|ai|machine learning/i.test(label[1])) line = label[2];
    const parts: string[] = [];
    let buffer = '';
    let depth = 0;
    for (const char of line) {
      if (char === '(') depth++;
      if (char === ')') depth = Math.max(0, depth - 1);
      if ((char === ',' || char === ';' || char === '|') && depth === 0) {
        if (buffer.trim()) parts.push(buffer.trim());
        buffer = '';
      } else buffer += char;
    }
    if (buffer.trim()) parts.push(buffer.trim());
    for (let part of parts) {
      part = part.replace(/^[-:]+|[-:]+$/g, '').trim();
      if (!part || /^(?:languages?|frameworks?|cloud|databases?|tools?|infrastructure)$/i.test(part)) continue;
      if (part.length > 55 && part.includes('(')) part = part.slice(0, part.indexOf('(')).trim();
      if (part && !values.some((v) => v.toLowerCase() === part.toLowerCase())) values.push(part);
    }
  }
  return values;
};

const parseExperience = (lines: string[]): any[] => {
  const entries: any[] = [];
  let pending: string[] = [];
  let bullets: string[] = [];
  const flush = () => {
    if (!pending.length && !bullets.length) return;
    const content = pending.map(cleanLine).filter((line) => line && !locationLike(line));
    const dateLine = content.find(dateLike) ?? '';
    const stripDate = (line: string) => line
      .replace(/\(?\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{4}\s*[—–-]\s*(?:present|current|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{4})\b\)?/ig, '')
      .replace(/\(?\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{1,2}\/)?\d{4}\s*[—–-]\s*(?:present|current|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{1,2}\/)?\d{4})\b\)?/ig, '')
      .replace(/[|—–-]\s*$/, '')
      .replace(/\s{2,}/g, ' ').trim();
    const facts = content.map(stripDate).filter(Boolean);
    let role = facts.find(roleLike) ?? '';
    let company = '';
    const joined = facts.find((line) => /\s+[|—–]\s+|\s+at\s+/i.test(line)) ?? facts[0] ?? '';
    const sep = joined.split(/\s+[|—–]\s+|\s+at\s+/i).map((v) => v.trim()).filter(Boolean);
    if (sep.length >= 2) {
      const leftRole = roleLike(sep[0]);
      const rightRole = roleLike(sep[1]);
      if (leftRole && !rightRole) { role = sep[0]; company = sep[1]; }
      else if (rightRole) { company = sep[0]; role = sep[1]; }
      else { company = sep[0]; }
    }
    if (!company) company = facts.find((line) => line !== role && !roleLike(line)) ?? '';
    if (!role) role = facts.find(roleLike) ?? '';
    if (!company && facts.length === 1 && /\sat\s/i.test(facts[0])) {
      const at = facts[0].split(/\sat\s/i); role = at[0]; company = at.slice(1).join(' at ');
    }
    if (role || company || bullets.length) entries.push({ company, role, ...dates(dateLine), bullets });
    pending = []; bullets = [];
  };
  for (const raw of lines) {
    const line = cleanLine(raw);
    if (!line || isDivider(line)) continue;
    if (/^[-•▪●]/.test(raw.trim())) { bullets.push(line); continue; }
    const startsNew = pending.length > 0 && bullets.length > 0
      && (roleLike(line) || (!dateLike(line) && !locationLike(line)));
    if (startsNew) flush();
    pending.push(line);
  }
  flush();
  return entries;
};

const parseProjects = (lines: string[]): any[] => {
  const projects: any[] = [];
  for (const raw of lines) {
    const line = cleanLine(raw);
    if (!line || isDivider(line)) continue;
    if (/^(?:https?:\/\/)?(?:www\.)?(?:github\.com|gitlab\.com)\//i.test(line)) {
      if (projects.length) projects[projects.length - 1].url = line.split(/\s+\|\s+/)[0];
      continue;
    }
    const colon = line.indexOf(':');
    if (colon > 0) {
      projects.push({ name: line.slice(0, colon).trim(), description: line.slice(colon + 1).trim(), technologies: [], url: '' });
      continue;
    }
    if (/^[-•▪●]/.test(raw.trim()) && projects.length) {
      projects[projects.length - 1].description += ` ${line}`;
      continue;
    }
    if (/\s{3,}/.test(raw)) {
      projects.push({ name: raw.trim().split(/\s{3,}/)[0], description: '', technologies: [], url: '' });
    } else if (projects.length && projects[projects.length - 1].description === '') {
      projects[projects.length - 1].description = line;
    } else {
      projects.push({ name: line, description: '', technologies: [], url: '' });
    }
  }
  return projects;
};

const parseEducation = (lines: string[]): any[] => {
  const entries: any[] = [];
  let current: any = null;
  const ensure = () => (current ??= { institution: '', degree: '', field: '', start_date: '', end_date: null, gpa: '' });
  const flush = () => { if (current && (current.institution || current.degree)) entries.push(current); current = null; };
  for (const raw of lines) {
    const line = cleanLine(raw);
    if (!line || isDivider(line)) continue;
    if (degreeLike(line)) {
      if (current?.degree) flush();
      const item = ensure();
      item.degree = line.replace(/\s{2,}.*$/, '').trim();
      const field = /\b(?:in|of)\s+([^,|(]+)(?:[,|(]|$)/i.exec(item.degree);
      item.field = field?.[1]?.trim() ?? '';
      Object.assign(item, dates(line));
    } else if (institutionLike(line)) {
      if (current?.institution && current?.degree) flush();
      ensure().institution = line;
    } else if (/^gpa\s*:/i.test(line)) ensure().gpa = line.replace(/^gpa\s*:\s*/i, '');
    else if (dateLike(line)) Object.assign(ensure(), dates(line));
  }
  flush();
  return entries;
};

const parseNamedList = (lines: string[]): any[] => lines.map(cleanLine).filter(Boolean).map((line) => {
  const colon = line.indexOf(':');
  return colon > 0 ? { name: line.slice(0, colon).trim(), description: line.slice(colon + 1).trim() } : { name: line };
});

export const heuristicResumeExtract = (text: string): any => {
  const { header, sections } = splitSections(String(text ?? ''));
  const email = (text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i) ?? [''])[0];
  const github = (text.match(/(?:https?:\/\/)?(?:www\.)?github\.com\/[^\s|]+/i) ?? [''])[0];
  const linkedin = (text.match(/(?:https?:\/\/)?(?:www\.)?linkedin\.com\/[^\s|]+/i) ?? [''])[0];
  const phone = (text.match(/(?:\+?\d[\d ().-]{7,}\d)/) ?? [''])[0];
  const forbidden = /@|https?:|linkedin|github|\.(?:com|org|net)\b|\d{3,}|\b(?:resume|curriculum vitae|professional summary|summary|skills|experience|education|projects)\b/i;
  let name = header.map(cleanLine).find((line) => {
    const stripped = line.replace(/,\s*(?:RN|BSN|CCRN|MBA|PMP|PE|CPA)(?:\s*,\s*(?:RN|BSN|CCRN|MBA|PMP|PE|CPA))*\s*$/i, '').trim();
    return !forbidden.test(stripped) && /^[A-Za-z][A-Za-z .'"-]{2,60}$/.test(stripped) && stripped.split(/\s+/).length <= 6;
  }) ?? '';
  name = name.replace(/,\s*(?:RN|BSN|CCRN|MBA|PMP|PE|CPA)(?:\s*,\s*(?:RN|BSN|CCRN|MBA|PMP|PE|CPA))*\s*$/i, '').trim();
  if (!name && email) {
    name = email.split('@')[0].split(/[._-]/).filter((part) => !/^(?:email|mail|contact|rn)$/i.test(part)).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
  }
  const skillsFlat = splitSkills(sections.skills ?? []);
  const projectLines = [...(sections.projects ?? [])];
  if (!projectLines.length) {
    for (const line of String(text ?? '').split(/\r?\n/)) {
      const match = /^\s*projects?\s*:\s*(.+)$/i.exec(line);
      if (match) projectLines.push(match[1]);
    }
  }
  const result = {
    identity: { name, email, phone, location: '', linkedin, github, website: '', summary: (sections.summary ?? []).join(' ') },
    skills: categorizeFlatSkills(skillsFlat),
    skills_flat: skillsFlat,
    experience: parseExperience(sections.experience ?? []),
    projects: parseProjects(projectLines),
    education: parseEducation(sections.education ?? []),
    achievements: parseNamedList(sections.achievements ?? []),
    certifications: parseNamedList(sections.certifications ?? []),
    leadership: parseNamedList(sections.leadership ?? []),
    _schema_version: 2,
    _extraction_mode: 'heuristic',
    _raw_text: String(text ?? ''),
  };
  result.skills = coerceSkills(result.skills);
  result.skills_flat = flattenSkills(result.skills);
  return result;
};

const KNOWN_TECH = ['Python', 'TypeScript', 'JavaScript', 'Java', 'Go', 'SQL', 'R', 'React', 'Next.js', 'Node.js', 'FastAPI', 'AWS', 'GCP', 'Azure', 'Kubernetes', 'Docker', 'Terraform', 'PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'Snowflake', 'Tableau', 'dbt'];

export const heuristicJDExtract = (text: string): any => {
  const lines = String(text ?? '').split(/\r?\n/).map(cleanLine).filter(Boolean);
  const label = (name: string) => lines.find((line) => new RegExp(`^(?:${name})\\s*:`, 'i').test(line))?.replace(new RegExp(`^(?:${name})\\s*:\\s*`, 'i'), '').trim() ?? '';
  let title = label('job title|job description|title');
  let company = label('company');
  const unlabeled = lines.filter((line) => !/^(?:company|location|job title|job description|title)\s*:/i.test(line) && !/^(?:requirements?|what you bring|responsibilities|nice to have)$/i.test(line));
  if (!title && unlabeled[0]) {
    const pair = unlabeled[0].split(/\s+[—–]\s+/);
    if (pair.length === 2 && roleLike(pair[1])) { company ||= pair[0]; title = pair[1]; }
    else if (unlabeled[1] && !roleLike(unlabeled[0]) && roleLike(unlabeled[1])) { company ||= unlabeled[0]; title = unlabeled[1]; }
    else title = unlabeled[0];
  }
  title = title.replace(/^(?:job title|job description|title)\s*:\s*/i, '').trim() || 'Untitled role';
  let req = false;
  const requirements: string[] = [];
  const responsibilities: string[] = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = cleanLine(raw);
    if (/^(?:requirements?|what you bring)\s*:? ?$/i.test(line)) { req = true; continue; }
    if (/^(?:responsibilities|nice to have|about the role)\s*:? ?$/i.test(line)) { req = false; continue; }
    if (req && line && !isDivider(line)) requirements.push(line);
  }
  const technologies = KNOWN_TECH.filter((tech) => new RegExp(`(^|[^a-z0-9])${tech.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i').test(text));
  const level = /\b(?:principal)\b/i.test(title) ? 'principal' : /\bstaff\b/i.test(title) ? 'staff' : /\bsenior\b|\bdirector\b|\bvp\b/i.test(title) ? 'senior' : /\bjunior\b|\bentry\b/i.test(title) ? 'entry' : /\bintern\b/i.test(title) ? 'intern' : 'mid';
  return {
    title, company, location: label('location'), description_summary: '', level,
    employment_type: /contract/i.test(text) ? 'contract' : /part[- ]time/i.test(text) ? 'part_time' : /internship/i.test(text) ? 'internship' : 'full_time',
    min_years_experience: Number((text.match(/(\d+)\+?\s+years?/i) ?? [0, 0])[1]),
    compensation_hint: '', requirements, nice_to_haves: [], responsibilities,
    technologies, keywords: [...new Set([...technologies, ...title.split(/\s+/).filter((word) => word.length > 3)])],
    _extraction_mode: 'heuristic', _raw_text: String(text ?? ''),
  };
};
