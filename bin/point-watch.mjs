#!/usr/bin/env node
// point-watch — is the R2 point line alive? (lib/pointwatch.mjs has the rules.) Reads R2 point/index.json through the CDN,
// the old line's point/index.json anonymously (raw.githubusercontent.com, read-only), the job conclusions of the recent
// scheduled point.yml runs (GitHub API, GH_TOKEN with actions:read) and its own previous verdict; writes
// `_status/point-watch.json` (1 GET + 1 PUT per run). Exit 1 and one annotation per finding when red.
//
//   node --env-file=.env bin/point-watch.mjs [--no-status]      (locally GH_TOKEN may be unset: public repo, anonymous)
import * as r2 from '../lib/r2.mjs';
import { MUTABLE } from '../lib/cachePolicy.mjs';
import { cutOff, rawUrl } from '../lib/oldline.mjs';
import { judgePoint, jobConclusion, planCatchUp, CATCHUP_TIERS } from '../lib/pointwatch.mjs';

const STATUS = '_status/point-watch.json';
const REPO = process.env.GITHUB_REPOSITORY ?? 'jppetry/buscosun-pipeline';
const OLD = rawUrl('main', 'point/index.json');
const RUNS = 16; // ≈ 8–10 h of scheduled point runs (one run per cron)
const noStatus = process.argv.includes('--no-status');
const gha = !!process.env.GITHUB_ACTIONS;

const getJson = async (url, headers = {}) => {
  const r = await fetch(url, { headers, cache: 'no-store' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};
const soft = async (what, fn) => { try { return await fn(); } catch (e) { console.log(`${what}: ${e.message}`); return null; } };

const gh = { accept: 'application/vnd.github+json', ...(process.env.GH_TOKEN ? { authorization: `Bearer ${process.env.GH_TOKEN}` } : {}) };
const API = `https://api.github.com/repos/${REPO}/actions`;
// Jobs of the newest point runs. `live`: a cron run, or a dispatch that was no dry run (a dry run executes dry-compare).
async function pointJobs() {
  const runs = [];
  for (const event of ['schedule', 'workflow_dispatch']) {
    const { workflow_runs = [] } = await getJson(`${API}/workflows/point.yml/runs?event=${event}&per_page=${RUNS}`, gh);
    runs.push(...workflow_runs);
  }
  const jobs = [];
  let waiting = 0;
  for (const run of runs) {
    if (['queued', 'pending', 'waiting', 'requested'].includes(run.status)) { waiting++; continue; }
    const { jobs: list = [] } = await getJson(`${API}/runs/${run.id}/jobs`, gh);
    const dry = list.some((j) => j.name === 'dry-compare' && j.conclusion !== 'skipped');
    if (run.event === 'workflow_dispatch' && dry) continue;
    for (const j of list) jobs.push({ name: j.name, conclusion: jobConclusion(j), startedAt: j.started_at, completedAt: j.completed_at, runId: run.id, live: run.event === 'schedule' ? 'schedule' : 'dispatch' });
  }
  return { jobs, waiting };
}

// Catch-up (only with --catch-up, i.e. the watchdog): starts at most one missed tier per check (rules: planCatchUp).
async function catchUp({ jobs, waiting }) {
  const rows = {};
  for (const t of CATCHUP_TIERS) {
    const doc = await soft(`point-${t}.json`, () => getJson(`${r2.publicUrl(`_status/point-${t}.json`)}?watch=${now}`));
    for (const row of doc?.runs ?? []) if (jobs.some((j) => j.name === t && String(j.runId) === String(row.job))) rows[row.job] = row;
  }
  const plan = planCatchUp({ now, jobs, waiting, rows });
  if (!plan) { console.log('[point-watch] catch-up: nothing to start'); return null; }
  const res = await fetch(`${API}/workflows/point.yml/dispatches`, { method: 'POST', headers: { ...gh, 'content-type': 'application/json' }, body: JSON.stringify({ ref: 'main', inputs: { tiers: plan.tier, dry: 'false' } }) });
  console.log(`[point-watch] catch-up: ${plan.tier} after failed run ${plan.runId} — dispatch HTTP ${res.status}`);
  return { ...plan, at: new Date(now).toISOString(), http: res.status };
}

const now = Date.now();
const [r2Idx, oldIdx, point, prev] = await Promise.all([
  soft('R2 point/index.json', () => getJson(`${r2.publicUrl('point/index.json')}?watch=${now}`)),
  soft('old point/index.json', () => { if (cutOff()) throw new Error('cut off'); return getJson(OLD); }),
  soft('point.yml jobs', pointJobs),
  soft('previous verdict', async () => { const o = await r2.get(STATUS); return o ? JSON.parse(o.body) : null; }),
]);
const scheduled = (point?.jobs ?? []).filter((j) => j.live === 'schedule' && j.completedAt);
const v = judgePoint({ now, r2: r2Idx, old: oldIdx, jobs: scheduled, state: prev?.state ?? null });
const caught = point && process.argv.includes('--catch-up') ? await soft('catch-up', () => catchUp(point)) : null;
if (!point) v.warn.push('point.yml job conclusions unreadable — failure rule not checked');

const f = v.facts;
console.log(`[point-watch] R2 published ${f.r2AgeMin ?? '?'} min ago · old line ${f.oldAgeMin ?? '?'} min ago · tiers ${Object.entries(f.tiers).map(([t, x]) => `${t} ${x.r2 ?? '—'}/${x.old ?? '—'}`).join(' ')} (R2/old)`);
for (const [name, l] of Object.entries(f.lastJobs)) console.log(`  ${name}: ${l.join(', ') || 'no scheduled run in view'}`);
for (const m of v.warn) console.log(gha ? `::warning title=point-watch::${m}` : `warning: ${m}`);
for (const m of v.red) console.log(gha ? `::error title=point-watch::${m}` : `RED: ${m}`);
console.log(`[point-watch] ${v.ok ? 'ok' : `RED (${v.red.length})`}`);

if (!noStatus) {
  const doc = { schema: 1, checkedAt: new Date(now).toISOString(), ok: v.ok, red: v.red, warn: v.warn, facts: f, state: v.state, catchUp: caught ?? prev?.catchUp ?? null, job: process.env.GITHUB_RUN_ID ?? 'local' };
  await r2.put(STATUS, JSON.stringify(doc, null, 1) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
}
process.exit(v.ok ? 0 : 1);
