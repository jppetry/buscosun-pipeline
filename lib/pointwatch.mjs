// Health judgement of the R2 point line (bin/point-watch.mjs, point-watchdog.yml). Pure: inputs in, verdict out.
// 30.11.: publish-point exited 1 in every point job from 07:43 to 20:53 UTC; R2 point stayed at 07:04 for ≈ 14 h and
// nothing turned red until the daily compare. These rules turn such an outage red within ≈ 2 h:
//   stale   R2 point/index.json older than STALE_MIN (point publishes hourly: stations-s at :50, t2/t1 in the other hours)
//   behind  a tier's latest run on R2 is older than the old line's at BEHIND_CHECKS consecutive checks (one check behind
//           is normal: the lines publish a few minutes apart)
//   failing the last FAIL_RUNS scheduled runs of one job (t1, t2, t3, stations-s) failed; one failure is a warning
export const STALE_MIN = 120;
export const BEHIND_CHECKS = 2;
export const FAIL_RUNS = 2;
export const JOBS = ['t1', 't2', 't3', 'stations-s'];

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
  if (!old) warn.push('old line point/index.json unreadable — tier lag not checked');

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
