/**
 * Refreshes src/data/github.json: the contribution heatmap and the latest
 * public commits, grouped by date and repo.
 *
 * Runs daily in CI, never during a build: the site reads the committed
 * snapshot, so a rate-limited or broken source can only make it older, never
 * break a deploy. Sources that fail leave the previous value in place.
 *
 * Env:
 *   GH_CONTRIB_TOKEN — classic PAT with read:user, for private + public
 *                      contribution levels (falls back to the public calendar).
 *   GH_TOKEN / GITHUB_TOKEN — REST auth, provided by CI.
 *
 *   node scripts/fetch-github.mjs
 */
import { readFile, writeFile } from 'node:fs/promises';

const FILE = new URL('../src/data/github.json', import.meta.url);
const USER = 'anik-amd';
const PROFILE = `https://github.com/${USER}`;
const UA = 'aniks/1.0 ( https://aniks.pages.dev )';
const TIMEOUT_MS = 20_000;

const MAX_DAYS = 4;
const MAX_REPOS_PER_DAY = 3;
const MAX_COMMITS_PER_REPO = 2;
const MAX_TOTAL_COMMITS = 16;
const MAX_REPOS_SCAN = 12;
const MAX_COMMITS_SCAN = 15;
const MAX_MESSAGE = 120;
const DAY_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dhaka',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const log = (message) => console.log(message);
const warn = (message) => console.warn(`warning: ${message}`);

const clean = (value) => String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();

const api = async (url, token, accept = 'application/vnd.github+json', body = null) => {
  const headers = { 'user-agent': UA, accept };
  if (token) headers.authorization = `Bearer ${token}`;
  const init = { headers, signal: AbortSignal.timeout(TIMEOUT_MS) };
  if (body) {
    headers['content-type'] = 'application/json';
    init.method = 'POST';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`${response.status} from ${url}`);
  return response;
};

const LEVELS = {
  NONE: 0,
  FIRST_QUARTILE: 1,
  SECOND_QUARTILE: 2,
  THIRD_QUARTILE: 3,
  FOURTH_QUARTILE: 4,
};

/** GraphQL calendar: private + public contributions when a read:user PAT is set. */
const readPrivateCalendar = async (token) => {
  if (!token) throw new Error('no GH_CONTRIB_TOKEN');
  const query = `query {
    user(login: "${USER}") {
      contributionsCollection {
        contributionCalendar {
          totalContributions
          weeks { contributionDays { date contributionLevel } }
        }
      }
    }
  }`;
  const response = await api('https://api.github.com/graphql', token, 'application/json', { query });
  const body = await response.json();
  if (body.errors?.length) throw new Error(body.errors[0].message);
  const calendar = body?.data?.user?.contributionsCollection?.contributionCalendar;
  if (!calendar || !Array.isArray(calendar.weeks)) throw new Error('GraphQL calendar missing');

  const days = calendar.weeks
    .flatMap((week) => (Array.isArray(week?.contributionDays) ? week.contributionDays : []))
    .map((day) => ({ date: day.date, level: LEVELS[day.contributionLevel] ?? 0 }))
    .filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day.date));
  if (days.length < 300) throw new Error(`GraphQL calendar too short (${days.length} days)`);
  return { total: Number(calendar.totalContributions) || 0, days };
};

/** Public contribution fragment. Same shape, no token needed. */
const readPublicCalendar = async () => {
  const response = await fetch('https://github.com/users/anik-amd/contributions', {
    headers: { 'user-agent': UA, accept: 'text/html' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${response.status} from github.com/contributions`);
  const html = await response.text();
  const days = [...html.matchAll(/data-date="([^"]+)"[^>]*data-level="([0-4])"/g)].map((match) => ({
    date: match[1],
    level: Number(match[2]),
  }));
  if (days.length < 300) throw new Error(`public calendar too short (${days.length} days)`);
  const total = Number(html.match(/([\d,]+)\s+contributions?\s+in\s+the\s+last\s+year/i)?.[1]?.replace(/,/g, '')) || 0;
  return { total, days };
};

const isOwnCommit = (entry) => {
  const login = entry?.author?.login ?? '';
  const name = entry?.commit?.author?.name ?? '';
  const email = entry?.commit?.author?.email ?? '';
  if (login.toLowerCase() === USER) return true;
  if (/\[bot\]/i.test(login) || /\[bot\]/i.test(name)) return false;
  if (login) return false;
  return /^anik\s+ahmed$/i.test(name.trim()) || /anikahmed0091@|anik-amd@|\/anik-amd\b/i.test(email);
};

/** Latest public commits by date, then repo. Public events no longer carry commit lists. */
const readRecentCommits = async (token) => {
  const reposUrl = new URL(`https://api.github.com/users/${USER}/repos`);
  reposUrl.searchParams.set('sort', 'pushed');
  reposUrl.searchParams.set('direction', 'desc');
  reposUrl.searchParams.set('per_page', '30');
  reposUrl.searchParams.set('type', 'owner');
  const repos = await (await api(reposUrl.href, token)).json();
  if (!Array.isArray(repos)) throw new Error('repo list missing');

  const cutoff = Date.now() - 180 * 86_400_000;
  const targets = repos
    .filter((repo) => !repo.archived && Date.parse(repo.pushed_at) > cutoff)
    .slice(0, MAX_REPOS_SCAN);

  const commits = [];
  for (const repo of targets) {
    const url = new URL(`https://api.github.com/repos/${USER}/${encodeURIComponent(repo.name)}/commits`);
    url.searchParams.set('per_page', String(MAX_COMMITS_SCAN));
    let list;
    try {
      list = await (await api(url.href, token)).json();
    } catch (error) {
      warn(`commits for ${repo.name}: ${error.message}`);
      continue;
    }
    if (!Array.isArray(list)) continue;

    for (const entry of list) {
      if (!isOwnCommit(entry)) continue;
      if (Array.isArray(entry.parents) && entry.parents.length > 1) continue; // merges
      const sha = typeof entry.sha === 'string' && /^[0-9a-f]{7,40}$/i.test(entry.sha) ? entry.sha : '';
      const date = Date.parse(entry?.commit?.author?.date);
      const message = clean(String(entry?.commit?.message ?? '').split('\n')[0]).slice(0, MAX_MESSAGE);
      if (!sha || !Number.isFinite(date) || !message) continue;
      commits.push({
        sha,
        repo: repo.name,
        name: repo.name,
        message,
        date,
        day: DAY_FORMAT.format(new Date(date)),
      });
    }
  }

  commits.sort((a, b) => b.date - a.date);

  // Group by the four most recent active days, not four calendar days from today.
  const byDay = new Map();
  for (const commit of commits) {
    if (!byDay.has(commit.day) && byDay.size >= MAX_DAYS) continue;
    if (!byDay.has(commit.day)) byDay.set(commit.day, new Map());
    const byRepo = byDay.get(commit.day);
    if (!byRepo.has(commit.repo) && byRepo.size >= MAX_REPOS_PER_DAY) continue;
    if (!byRepo.has(commit.repo)) byRepo.set(commit.repo, []);
    const list = byRepo.get(commit.repo);
    if (list.length < MAX_COMMITS_PER_REPO) {
      list.push({ sha: commit.sha, message: commit.message });
    }
  }

  let budget = MAX_TOTAL_COMMITS;
  const recent = [];
  for (const [date, byRepo] of byDay) {
    const reposOut = [];
    for (const [name, list] of byRepo) {
      if (budget <= 0) break;
      const take = list.slice(0, budget);
      reposOut.push({ name, commits: take });
      budget -= take.length;
    }
    if (reposOut.length) recent.push({ date, repos: reposOut });
  }
  return recent;
};

const readSnapshot = async () => {
  try {
    return JSON.parse(await readFile(FILE, 'utf8'));
  } catch {
    return null;
  }
};

const previous = await readSnapshot();
const token = process.env.GH_CONTRIB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const restToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || token;

let calendar = previous?.calendar ?? null;
let total = previous?.total ?? 0;
const calendarResult = await readPrivateCalendar(process.env.GH_CONTRIB_TOKEN || '')
  .catch((error) => {
    warn(`private calendar: ${error.message}`);
    return readPublicCalendar().catch((fallback) => {
      warn(`public calendar: ${fallback.message}`);
      return null;
    });
  });
if (calendarResult) {
  calendar = calendarResult.days;
  total = calendarResult.total;
}

let recent = previous?.recent ?? [];
recent = await readRecentCommits(restToken).catch((error) => {
  warn(`commits: ${error.message}`);
  return previous?.recent ?? [];
});

if (!calendar?.length && recent.length === 0) {
  warn('nothing to write, keeping the snapshot');
  process.exit(0);
}

const now = new Date().toISOString();
const today = now.slice(0, 10);
const next = {
  updated: previous?.updated ?? null,
  checkedAt: now,
  profile: PROFILE,
  total,
  calendar,
  recent,
};
const comparable = (value) =>
  JSON.stringify({ ...value, updated: undefined, checkedAt: undefined });
if (previous && comparable(previous) === comparable(next)) {
  if ((previous.checkedAt ?? previous.updated ?? '').slice(0, 10) === today) {
    log('snapshot unchanged');
    process.exit(0);
  }
  next.updated = previous.updated ?? null;
  await writeFile(FILE, `${JSON.stringify(next, null, 2)}\n`);
  log(`snapshot checked at ${next.checkedAt}`);
  process.exit(0);
}

next.updated = now;
await writeFile(FILE, `${JSON.stringify(next, null, 2)}\n`);
log(`snapshot updated at ${next.updated}`);
