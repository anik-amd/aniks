/**
 * Daily refresh backstop.
 *
 * GitHub's `schedule` trigger is best-effort: runs arrive hours late or not at
 * all. The snapshots are committed once a day at 18:17 UTC (00:17 Asia/Dhaka),
 * and this Worker wakes at 20:17 UTC to check whether that refresh actually
 * landed. If a snapshot is still older than STALE_HOURS it dispatches ci.yml
 * once, which does the same fetch, build and deploy a scheduled run would.
 *
 * It never dispatches on a read it could not parse: a broken fetch means the
 * workflow is left alone rather than started blind. Nothing here touches
 * ListenBrainz, Hardcover or GitHub contents; the token only needs
 * Actions: read and write on one repository.
 */

const RAW = 'https://raw.githubusercontent.com/anik-amd/aniks/main/src/data/';
const SNAPSHOTS = ['activity.json', 'github.json'];

// A nightly refresh makes the snapshots at most ~24h old. The backstop runs
// ~2h after the scheduled slot, so a fresh snapshot is ~2h old and a missed
// one is ~26h. 18h sits cleanly between the two.
export const STALE_HOURS = 18;

/**
 * Decide whether a refresh is needed. Pure so it can be tested offline.
 *
 * Each snapshot is `{ name, ok, checkedAt, updated }`. Returns
 * `{ refresh, reasons }` and is deliberately conservative: one unreadable
 * snapshot and nothing is dispatched.
 */
export const needsRefresh = (snapshots, now = Date.now()) => {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    return { refresh: false, reasons: ['no snapshots read'] };
  }

  const readable = snapshots.filter((snapshot) => snapshot && snapshot.ok === true);
  const failed = snapshots
    .filter((snapshot) => !snapshot || snapshot.ok !== true)
    .map((snapshot) => `${snapshot?.name ?? 'unknown'} (${snapshot?.cause ?? 'unreadable'})`);

  // Nothing readable means the backstop has no evidence at all, so it stays
  // quiet rather than starting a run on a guess.
  if (readable.length === 0) {
    return { refresh: false, reasons: [`could not read ${failed.join(', ')}`] };
  }

  const stale = [];
  for (const snapshot of readable) {
    const stamp = snapshot.checkedAt ?? snapshot.updated;
    const time = Date.parse(stamp ?? '');
    if (Number.isNaN(time)) {
      stale.push(`${snapshot.name} has no readable timestamp`);
      continue;
    }
    const hours = (now - time) / 3_600_000;
    if (hours > STALE_HOURS) {
      stale.push(`${snapshot.name} is ${Math.round(hours)}h old`);
    }
  }

  // A snapshot that could not be read must not veto a real stale reading: one
  // flaky fetch would otherwise switch the whole backstop off silently.
  if (stale.length === 0) {
    return {
      refresh: false,
      reasons: failed.length > 0 ? ['snapshots are fresh', ...failed] : ['snapshots are fresh'],
    };
  }
  return { refresh: true, reasons: [...stale, ...failed] };
};

const readSnapshots = async (origin) => {
  return await Promise.all(
    SNAPSHOTS.map(async (name) => {
      try {
        const response = await fetch(`${origin}${name}`, { cf: { cacheTtl: 0 } });
        if (!response.ok) return { name, ok: false, cause: `status ${response.status}` };
        const text = await response.text();
        try {
          const body = JSON.parse(text);
          return { name, ok: true, checkedAt: body.checkedAt, updated: body.updated };
        } catch {
          // Kept short on purpose: it lands in the cron log, which is the only
          // place a silent read failure is ever visible.
          return { name, ok: false, cause: `unreadable json: ${text.slice(0, 60)}` };
        }
      } catch (error) {
        return { name, ok: false, cause: `fetch failed: ${error?.message ?? error}` };
      }
    }),
  );
};

const dispatch = async (env, reason) => {
  const response = await fetch(
    `https://api.github.com/repos/${env.REPO}/actions/workflows/${env.WORKFLOW}/dispatches`,
    {
      method: 'POST',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${env.REFRESH_TOKEN}`,
        'content-type': 'application/json',
        'user-agent': 'aniks-refresh-backstop',
        'x-github-api-version': '2022-11-28',
      },
      body: JSON.stringify({ ref: env.REF ?? 'main', inputs: { persist: 'true' } }),
    },
  );

  return {
    status: response.status,
    ok: response.ok,
    reason,
    body: response.ok ? '' : (await response.text()).slice(0, 300),
  };
};

const run = async (env, { force = false } = {}) => {
  const snapshots = await readSnapshots(RAW);
  const verdict = needsRefresh(snapshots);

  if (!verdict.refresh && !force) {
    return {
      dispatched: false,
      reasons: verdict.reasons,
      snapshots: snapshots.map(({ name, ok, checkedAt }) => ({ name, ok, checkedAt })),
    };
  }

  const reason = force ? 'forced' : verdict.reasons.join('; ');
  const result = await dispatch(env, reason);
  if (!result.ok) {
    throw new Error(`dispatch failed (${result.status}): ${result.body}`);
  }
  return { dispatched: true, reasons: verdict.reasons, dispatchStatus: result.status };
};

export default {
  async scheduled(controller, env) {
    const result = await run(env);
    console.log(JSON.stringify({ event: 'cron', at: controller.scheduledTime, ...result }));
  },

  // POST /run already triggers a real check. POST /run?force=1 skips the
  // freshness test, which is how the dispatch path is proven once after a
  // deploy instead of waiting for a day GitHub may or may not miss.
  async fetch(request, env) {
    const url = new URL(request.url);
    const expected = env.REFRESH_TOKEN;
    const given = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');

    if (!expected || given !== expected) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }

    if (request.method !== 'POST' || url.pathname !== '/run') {
      return Response.json({ error: 'not found' }, { status: 404 });
    }

    try {
      const result = await run(env, { force: url.searchParams.get('force') === '1' });
      return Response.json(result);
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 502 });
    }
  },
};
