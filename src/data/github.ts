/**
 * The GitHub snapshot, validated.
 *
 * `scripts/fetch-github.mjs` writes github.json; this module is the only thing
 * that reads it. Everything is treated as untrusted: a field that fails
 * validation is dropped rather than rendered.
 */
import raw from './github.json';

export type Day = { date: string; level: 0 | 1 | 2 | 3 | 4 };
export type Commit = { sha: string; message: string };
export type RepoGroup = { name: string; commits: Commit[] };
export type DateGroup = { date: string; repos: RepoGroup[] };
export type Github = {
  updated: string | null;
  profile: string;
  total: number;
  calendar: Day[];
  recent: DateGroup[];
};

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const SHA = /^[0-9a-f]{7,40}$/i;
const REPO_NAME = /^[a-z0-9._-]+$/i;
const MAX_MESSAGE = 120;
const MAX_DAYS = 4;
const MAX_REPOS = 3;
const MAX_COMMITS = 2;

const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';

const isoDate = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
};

const readCalendar = (value: unknown): Day[] => {
  if (!Array.isArray(value)) return [];
  const days: Day[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const source = entry as Record<string, unknown>;
    if (typeof source.date !== 'string' || !ISO_DAY.test(source.date)) continue;
    const level = Number(source.level);
    if (!Number.isInteger(level) || level < 0 || level > 4) continue;
    days.push({ date: source.date, level: level as Day['level'] });
  }
  return days;
};

const readRecent = (value: unknown): DateGroup[] => {
  if (!Array.isArray(value)) return [];
  const groups: DateGroup[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const source = entry as Record<string, unknown>;
    if (typeof source.date !== 'string' || !ISO_DAY.test(source.date)) continue;
    if (!Array.isArray(source.repos)) continue;

    const repos: RepoGroup[] = [];
    for (const repo of source.repos) {
      if (!repo || typeof repo !== 'object') continue;
      const item = repo as Record<string, unknown>;
      const name = text(item.name, 100);
      if (!REPO_NAME.test(name) || !Array.isArray(item.commits)) continue;

      const commits: Commit[] = [];
      for (const commit of item.commits) {
        if (!commit || typeof commit !== 'object') continue;
        const c = commit as Record<string, unknown>;
        const sha = typeof c.sha === 'string' && SHA.test(c.sha) ? c.sha : '';
        const message = text(c.message, MAX_MESSAGE);
        if (!sha || !message) continue;
        commits.push({ sha, message });
        if (commits.length === MAX_COMMITS) break;
      }
      if (commits.length === 0) continue;
      repos.push({ name, commits });
      if (repos.length === MAX_REPOS) break;
    }
    if (repos.length === 0) continue;
    groups.push({ date: source.date, repos });
    if (groups.length === MAX_DAYS) break;
  }
  return groups;
};

const source = raw as Record<string, unknown>;

export const GITHUB: Github = {
  updated: isoDate(source.updated),
  profile: 'https://github.com/anik-amd',
  total: Number.isFinite(Number(source.total)) ? Math.max(0, Number(source.total)) : 0,
  calendar: readCalendar(source.calendar),
  recent: readRecent(source.recent),
};
