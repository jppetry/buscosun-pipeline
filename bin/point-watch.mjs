#!/usr/bin/env node
// point-watch — is the R2 point line alive? (lib/pointwatch.mjs has the rules.) Reads R2 point/index.json through the CDN,
// the old line's point/index.json anonymously (raw.githubusercontent.com, read-only), the job conclusions of the recent
// scheduled point.yml runs (GitHub API, GH_TOKEN with actions:read) and its own previous verdict; writes
// `_status/point-watch.json` (1 GET + 1 PUT per run). Exit 1 and one annotation per finding when red.
//
//   node --env-file=.env bin/point-watch.mjs [--no-status]      (locally GH_TOKEN may be unset: public repo, anonymous)
import * as r2 from '../lib/r2.mjs';
import { MUTABLE } from '../lib/cachePolicy.mjs';
import { judgePoint } from '../lib/pointwatch.mjs';

const STATUS = '_status/point-watch.json';
const REPO = process.env.GITHUB_REPOSITORY ?? 'jppetry/buscosun-pipeline';
const OLD = 'https://raw.githubusercontent.com/jppetry/buscosun-data/main/point/index.json';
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
async function scheduledJobs() {
  const runs = await getJson(`https://api.github.com/repos/${REPO}/actions/workflows/point.yml/runs?event=schedule&status=completed&per_page=${RUNS}`, gh);
  const out = [];
  for (const run of runs.workflow_runs ?? []) {
    const { jobs = [] } = await getJson(`https://api.github.com/repos/${REPO}/actions/runs/${run.id}/jobs`, gh);
    for (const j of jobs) out.push({ name: j.name, conclusion: j.conclusion, completedAt: j.completed_at, runId: run.id });
  }
  return out;
}

const now = Date.now();
const [r2Idx, oldIdx, jobs, prev] = await Promise.all([
  soft('R2 point/index.json', () => getJson(`${r2.publicUrl('point/index.json')}?watch=${now}`)),
  soft('old point/index.json', () => getJson(OLD)),
  soft('point.yml jobs', scheduledJobs),
  soft('previous verdict', async () => { const o = await r2.get(STATUS); return o ? JSON.parse(o.body) : null; }),
]);
const v = judgePoint({ now, r2: r2Idx, old: oldIdx, jobs: jobs ?? [], state: prev?.state ?? null });
if (jobs === null) v.warn.push('point.yml job conclusions unreadable — failure rule not checked');

const f = v.facts;
console.log(`[point-watch] R2 published ${f.r2AgeMin ?? '?'} min ago · old line ${f.oldAgeMin ?? '?'} min ago · tiers ${Object.entries(f.tiers).map(([t, x]) => `${t} ${x.r2 ?? '—'}/${x.old ?? '—'}`).join(' ')} (R2/old)`);
for (const [name, l] of Object.entries(f.lastJobs)) console.log(`  ${name}: ${l.join(', ') || 'no scheduled run in view'}`);
for (const m of v.warn) console.log(gha ? `::warning title=point-watch::${m}` : `warning: ${m}`);
for (const m of v.red) console.log(gha ? `::error title=point-watch::${m}` : `RED: ${m}`);
console.log(`[point-watch] ${v.ok ? 'ok' : `RED (${v.red.length})`}`);

if (!noStatus) {
  const doc = { schema: 1, checkedAt: new Date(now).toISOString(), ok: v.ok, red: v.red, warn: v.warn, facts: f, state: v.state, job: process.env.GITHUB_RUN_ID ?? 'local' };
  await r2.put(STATUS, JSON.stringify(doc, null, 1) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
}
process.exit(v.ok ? 0 : 1);
