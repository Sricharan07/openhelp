const parseMonth = (value: unknown): number | null => {
  const match = /^(\d{4})(?:-(\d{1,2}))?/.exec(String(value ?? '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2] ?? 1);
  return Number.isFinite(year) && month >= 1 && month <= 12 ? year * 12 + month - 1 : null;
};

export const computeTotalExperience = (resume: any): number => {
  const now = new Date();
  const current = now.getUTCFullYear() * 12 + now.getUTCMonth();
  const ranges: Array<[number, number]> = [];
  for (const entry of Array.isArray(resume?.experience) ? resume.experience : []) {
    const start = parseMonth(entry?.start_date);
    if (start === null) continue;
    const end = parseMonth(entry?.end_date) ?? current;
    if (end >= start) ranges.push([start, end + 1]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  const months = merged.reduce((sum, [start, end]) => sum + end - start, 0);
  return Math.round((months / 12) * 10) / 10;
};
