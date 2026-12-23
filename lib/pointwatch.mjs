// Health judgement of the R2 point line (bin/point-watch.mjs, point-watchdog.yml). Pure: inputs in, verdict out.
// 30.11.: publish-point exited 1 in every point job from 07:43 to 20:53 UTC; R2 point stayed at 07:04 for ≈ 14 h and
// nothing turned red until the daily compare. These rules turn such an outage red within ≈ 2 h:
//   stale   R2 point/index.json older than STALE_MIN (point publishes hourly: stations-s at :50, t2/t1 in the other hours)
//   behind  a tier's latest run on R2 is older than the old line's at BEHIND_CHECKS consecutive checks (one check behind
//           is normal: the lines publish a few minutes apart)
//   old tier  without the old line: a tier's live run id older than TIER_STALE_H
//   failing the last FAIL_RUNS scheduled runs of one job (t1, t2, t3, stations-s) failed; one failure is a warning
export const STALE_MIN = 120;
export const BEHIND_CHECKS = 2;
export const FAIL_RUNS = 2;
// Without the old line a tier is judged by the age of its run id: highest normal age (cron gap + build + source delay:
// t1 ≈ 5, t2 ≈ 11, t3 ≈ 22 h) plus about half a cron gap — one missed run is seen, a normal wait is not. Set.
export const TIER_STALE_H = { t1: 7, t2: 15, t3: 30 };
export const JOBS = ['t1', 't2', 't3', 'stations-s'];

// Catch-up (planCatchUp): tiers started again once after a failed scheduled run, most urgent first. stations-s is left to
// its own hourly cron.
export const CATCHUP_TIERS = ['t1', 't2', 't3'];
export const CATCHUP_MAX_AGE_MIN = 360;
// GitHub reports a job that hit timeout-minutes as `cancelled`; one cancelled after this long counts as timed out (the
// limits of t1–t3 are 60–90 min, 40–60 before 02.12.), a shorter one was stopped by hand.
export const TIMEOUT_MIN = 40;

/** Conclusion of a GitHub job, with time limit hits as `timed_out`. */
export function jobConclusion(j) {
  const min = (Date.parse(j.completed_at) - Date.parse(j.started_at)) / 60_000;
  return j.conclusion === 'cancelled' && min >= TIMEOUT_MIN ? 'timed_out' : j.conclusion;
}

/** True if a job's status row (`_status/point-<tier>.json`) holds a 429 or 503 of a source (R2 itself does not count). */
export const throttled = (row) => Object.keys(row?.bad ?? {}).some((k) => !k.startsWith('r2') && / (429|503)\b/.test(k));

/**
 * One tier to start again, or null. A tier qualifies if its newest scheduled job failed or timed out within
 * CATCHUP_MAX_AGE_MIN, no live dispatch of the tier began after that (one attempt per failed run, whatever its outcome)
 * and the failed run was not throttled. Nothing while a live run waits: it may be the missing tier itself.
 * @param {object} p
 * @param {number} p.now                     ms
 * @param {{name: string, conclusion: string|null, startedAt: string, completedAt: string|null, runId: number, live: 'schedule'|'dispatch'}[]} p.jobs
 * @param {number} p.waiting                 point runs queued or pending
 * @param {Record<string, object|null>} p.rows  runId → status row of that job (null/absent = unknown: no attempt)
 * @returns {{tier: string, runId: number}|null}
 */
export function planCatchUp({ now, jobs, waiting, rows }) {
  if (waiting > 0) return null;
  for (const tier of CATCHUP_TIERS) {
    const mine = jobs.filter((j) => j.name === tier && j.conclusion !== 'skipped');
    if (mine.some((j) => !j.completedAt)) continue; // the tier is running
    const last = mine.filter((j) => j.live === 'schedule').sort((a, b) => (a.completedAt < b.completedAt ? 1 : -1))[0];
    if (!last || !['failure', 'timed_out'].includes(last.conclusion)) continue;
    if (ageMin(last.completedAt, now) > CATCHUP_MAX_AGE_MIN) continue;
    if (mine.some((j) => j.live === 'dispatch' && j.startedAt > last.completedAt)) continue;
    const row = rows[last.runId];
    if (!row || throttled(row)) continue;
    return { tier, runId: last.runId };
  }
  return null;
}

const ageMin = (iso, now) => (iso ? Math.round((now - Date.parse(iso)) / 60_000) : null);

/**
 * @param {object} p
 * @param {number} p.now                     ms
 * @param {object|null} p.r2                 R2 point/index.json (publishedAt, latestByTier)
 * @param {object|null} p.old                old line point/index.json
 * @param {{name: string, conclusion: string, completedAt: string, runId: number}[]} p.jobs  scheduled point jobs, any order
 * @param {object|null} p.state              previous verdict's `state`
 * @returns {{ok: boolean, red: string[], warn: string[], state: object, facts: object}}
 */
export function judgePoint({ now, r2, old, jobs = [], state = null }) {
  const red = [], warn = [];
  const r2Age = ageMin(r2?.publishedAt, now), oldAge = ageMin(old?.publishedAt, now);
  if (!r2) red.push('R2 point/index.json unreadable');
  else if (r2Age === null || r2Age > STALE_MIN) red.push(`stale: R2 point/index.json published ${r2Age ?? '?'} min ago (limit ${STALE_MIN}; old line ${oldAge ?? '?'} min ago)`);

  const behind = {};
  const tiers = {};
  for (const [t, o] of Object.entries(old?.latestByTier ?? {})) {
    const mine = r2?.latestByTier?.[t]?.run ?? null;
    tiers[t] = { r2: mine, old: o?.run ?? null };
    if (!o?.run || (mine && mine >= o.run)) continue;
    const prev = state?.behind?.[t];
    const seen = (prev ? prev.seen : 0) + 1;
    behind[t] = { oldRun: o.run, r2Run: mine, since: prev?.since ?? new Date(now).toISOString(), seen };
    const msg = `behind: ${t} on R2 is ${mine ?? 'absent'}, the old line has ${o.run} (seen at ${seen} check${seen > 1 ? 's' : ''} since ${behind[t].since})`;
    (seen >= BEHIND_CHECKS ? red : warn).push(msg);
  }
  if (!old) {
    for (const [t, m] of Object.entries(r2?.latestByTier ?? {})) {
      const h = (now - Date.parse(m?.runAt)) / 3.6e6;
      tiers[t] = { r2: m?.run ?? null, old: null };
      if (TIER_STALE_H[t] && !(h <= TIER_STALE_H[t])) red.push(`old tier: ${t} on R2 is still ${m?.run ?? 'absent'}, ${Number.isFinite(h) ? h.toFixed(1) : '?'} h (limit ${TIER_STALE_H[t]})`);
    }
  }

  const byJob = {};
  for (const j of jobs) if (JOBS.includes(j.name) && ['success', 'failure', 'timed_out'].includes(j.conclusion)) (byJob[j.name] ??= []).push(j);
  const lastJobs = {};
  for (const name of JOBS) {
    const list = (byJob[name] ?? []).sort((a, b) => (a.completedAt < b.completedAt ? 1 : -1));
    lastJobs[name] = list.slice(0, FAIL_RUNS).map((j) => `${j.conclusion}@${j.completedAt}`);
    let n = 0;
    while (n < list.length && list[n].conclusion !== 'success') n++;
    if (n >= FAIL_RUNS) red.push(`failing: point job ${name} failed in its last ${n} scheduled runs (newest run ${list[0].runId})`);
    else if (n === 1) warn.push(`point job ${name} failed in its newest scheduled run ${list[0].runId}`);
  }

  return { ok: red.length === 0, red, warn, state: { behind }, facts: { r2PublishedAt: r2?.publishedAt ?? null, r2AgeMin: r2Age, oldPublishedAt: old?.publishedAt ?? null, oldAgeMin: oldAge, tiers, lastJobs } };
}
