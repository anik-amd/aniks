/**
 * Offline tests for the refresh backstop in worker/index.js.
 *
 * The decision that matters is "should I wake GitHub Actions today?", and a
 * wrong answer either double-deploys the site or leaves a stale shelf up. No
 * network here: the snapshots are passed in by hand.
 *
 *   node scripts/test-worker.mjs
 */
import { needsRefresh, STALE_HOURS } from '../worker/index.js';

const errors = [];
let checks = 0;

const test = (name, fn) => {
  checks += 1;
  try {
    fn();
  } catch (error) {
    errors.push(`${name}: ${error.message}`);
  }
};

const equal = (actual, expected, what) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};

const now = Date.parse('2026-12-28T20:17:00Z');
const hoursAgo = (hours) => new Date(now - hours * 3_600_000).toISOString();

const fresh = { name: 'activity.json', ok: true, checkedAt: hoursAgo(2), updated: hoursAgo(30) };
const freshGit = { name: 'github.json', ok: true, checkedAt: hoursAgo(2), updated: hoursAgo(30) };

test('a refresh that just landed needs no wake-up', () => {
  const verdict = needsRefresh([fresh, freshGit], now);
  equal(verdict.refresh, false, 'refresh');
});

test('a snapshot from yesterday triggers one wake-up', () => {
  const old = { ...freshGit, checkedAt: hoursAgo(26) };
  const verdict = needsRefresh([fresh, old], now);
  equal(verdict.refresh, true, 'refresh');
  equal(verdict.reasons.length, 1, 'only the stale snapshot is named');
  equal(verdict.reasons[0].startsWith('github.json'), true, 'reason names github.json');
});

test('updated is used when checkedAt is missing', () => {
  const noHeartbeat = { name: 'activity.json', ok: true, updated: hoursAgo(26) };
  equal(needsRefresh([noHeartbeat], now).refresh, true, 'refresh');
});

test('an unreadable timestamp counts as stale, not as fresh', () => {
  const broken = { name: 'activity.json', ok: true, checkedAt: 'not-a-date' };
  equal(needsRefresh([broken], now).refresh, true, 'refresh');
});

test('a failed fetch never dispatches when the rest is fresh and readable', () => {
  const failed = { name: 'activity.json', ok: false, cause: 'status 500' };
  const verdict = needsRefresh([failed, freshGit], now);
  equal(verdict.refresh, false, 'refresh');
  equal(verdict.reasons.some((r) => r.includes('status 500')), true, 'the cause is reported');
});

test('one unreadable snapshot cannot veto a stale one', () => {
  const failed = { name: 'activity.json', ok: false, cause: 'unreadable json' };
  const old = { ...freshGit, checkedAt: hoursAgo(26) };
  const verdict = needsRefresh([failed, old], now);
  equal(verdict.refresh, true, 'refresh');
  equal(verdict.reasons[0].startsWith('github.json is'), true, 'the stale read leads');
});

test('both snapshots unreadable stays quiet', () => {
  const a = { name: 'activity.json', ok: false, cause: 'status 503' };
  const b = { name: 'github.json', ok: false, cause: 'fetch failed' };
  const verdict = needsRefresh([a, b], now);
  equal(verdict.refresh, false, 'refresh');
  equal(verdict.reasons[0].includes('could not read'), true, 'explains itself');
});

test('both snapshots missing is silence, not a dispatch', () => {
  equal(needsRefresh([], now).refresh, false, 'refresh');
  equal(needsRefresh(undefined, now).refresh, false, 'refresh on undefined');
});

test('the threshold sits between a nightly run and a missed one', () => {
  equal(STALE_HOURS > 2 && STALE_HOURS < 26, true, 'STALE_HOURS is between 2h and 26h');
});

if (errors.length > 0) {
  for (const error of errors) console.error(`not ok - ${error}`);
  console.error(`\nworker tests: ${errors.length} of ${checks} failed`);
  process.exit(1);
}

console.log(`worker tests: ${checks} passed`);
