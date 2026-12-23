#!/usr/bin/env node
// point-ledger [--keep-h 120] [--no-status] — hourly (ledger.yml). Records the source holdings of every point run both lines
// hold right now into `_pipeline/ledger/point.json`, before the producers prune them (t1 after 9 h, t2/t3 after 24 h):
//   per run and tier t1/t2/t3: `tiers[].net` files/absent and `dropped` of point/<run>/run.json (lib/ledger.mjs tierSig)
//   per run of point/stations/<run>/ and point/stations-s/<run>/: source, source run, station count
// Old line: tree of main (blobless depth 1) and raw files at that SHA; R2: the point manifest and S3 GETs. A tier keeps the
// first signature seen per side; a later different one replaces it (`changed`). `ledger/point-recorded.json` (committed)
// adds holdings measured before the ledger existed (named evidence, no signatures).
// Report: `_status/point-sources.json` — the last 24 h per run and tier: same / r2-more / r2-lost / one side only. A loss
// seen for the first time (R2 fewer files or a dropped source the old line kept) turns the run red, and so does a source
// below half of its usual count on R2 (lib/holdings.mjs) — the only check left without the old line.
import { readFileSync, existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';
import { MUTABLE } from '../lib/cachePolicy.mjs';
import { lsTree, rawUrl, reachable, warnUnreachable, UNREACHABLE } from '../lib/oldline.mjs';
import { expectedNet, holdingsGaps, gapText } from '../lib/holdings.mjs';
import { loadLedger, saveLedger, prune, runMs, tierSig, stationsSig, entryVerdict } from '../lib/ledger.mjs';

const { values: a } = parseArgs({ options: { 'keep-h': { type: 'string', default: '120' }, 'no-status': { type: 'boolean', default: false } } });
const log = (m) => console.log(`[point-ledger] ${m}`);
const RUN_DOC = /^point\/(\d{10})\/run\.json$/;
const STN_DOC = /^point\/(stations|stations-s)\/(\d{10})\/stations\.json$/;

async function getJson(url) {
  for (let i = 1; i <= 3; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (res.status === 404) return null;
      if (res.ok) return await res.json();
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 1000 * i));
  }
  throw new Error(`fetch failed: ${url}`);
}
const r2Json = async (p) => { const o = await r2.get(p); return o ? JSON.parse(o.body.toString('utf8')) : null; };

// Old line unreachable or gone: the R2 side is still recorded, the report carries a warning, nothing turns red for it.
let gone = null, old = {};
const oldLine = reachable(['main']);
const sha = oldLine.ok ? oldLine.shas.main : null;
try {
  if (!oldLine.ok) throw new Error(oldLine.why);
  old = lsTree({ dir: mkdtempSync(join(tmpdir(), 'pl-')), sha, prefixes: ['point'] });
} catch (e) { gone = String(e.stderr || e.message).trim().split('\n')[0].slice(0, 160); warnUnreachable('point sources', gone); }
const m = await manifest.load('point');
if (!m) throw new Error('no point manifest');
const docs = [...new Set([...Object.keys(old), ...Object.keys(m.files)])].filter((p) => RUN_DOC.test(p) || STN_DOC.test(p)).sort();
const { doc: L, etag } = await loadLedger('point');
const now = new Date().toISOString();
const fresh = []; // [run, tier] recorded or changed in this pass

function record(run, tier, side, sig) {
  if (!sig) return;
  const e = ((L.runs[run] ??= {})[tier] ??= {});
  const cur = e[side];
  if (cur && JSON.stringify(cur) === JSON.stringify(sig)) return;
  if (cur) e.changed = (e.changed ?? 0) + 1;
  e[side] = sig; e[`${side}At`] = now;
  fresh.push([run, tier]);
}

const { errors } = await r2.parallel(docs, 8, async (p) => {
  const rm = RUN_DOC.exec(p), sm = STN_DOC.exec(p);
  const run = rm ? rm[1] : sm[2];
  if (sm) {
    const tier = sm[1];
    const e = L.runs[run]?.[tier];
    if (e?.old && e?.r2) return; // path-unique, never changes once both sides are recorded
    const [o, n] = await Promise.all([old[p] && !e?.old ? getJson(rawUrl(sha, p)) : null, m.files[p] && !e?.r2 ? r2Json(p) : null]);
    record(run, tier, 'old', stationsSig(o)); record(run, tier, 'r2', stationsSig(n));
    return;
  }
  const [o, n] = await Promise.all([old[p] ? getJson(rawUrl(sha, p)) : null, m.files[p] ? r2Json(p) : null]);
  for (const tier of ['t1', 't2', 't3']) { record(run, tier, 'old', tierSig(o, tier)); record(run, tier, 'r2', tierSig(n, tier)); }
});
for (const e of errors) log(`read failed: ${e.item} (${e.error.message})`);

// Holdings measured before this ledger existed (deviations.md, compare reports): verdicts with their evidence.
const recFile = join(fileURLToPath(new URL('..', import.meta.url)), 'ledger', 'point-recorded.json');
if (existsSync(recFile)) {
  for (const [run, tiers] of Object.entries(JSON.parse(readFileSync(recFile, 'utf8')).runs ?? {})) {
    for (const [tier, rec] of Object.entries(tiers)) { const e = ((L.runs[run] ??= {})[tier] ??= {}); if (!e.recorded) e.recorded = rec; }
  }
}
const removed = prune(L, Number(a['keep-h']) * 3.6e6);

const since = Date.now() - 24 * 3.6e6;
const rows = [];
for (const [run, tiers] of Object.entries(L.runs).sort()) {
  if (runMs(run) < since) continue;
  for (const [tier, e] of Object.entries(tiers)) {
    // Holdings against the R2 line's own usual count (lib/holdings.mjs) — works without the old line.
    const gaps = e.r2 ? holdingsGaps(e.r2, expectedNet(L.runs, tier, { exclude: run })) : [];
    rows.push({ run, tier, ...entryVerdict(e), ...(gaps.length ? { gaps } : {}) });
  }
}
const freshKeys = new Set(fresh.map(([r, t]) => `${r}|${t}`));
const newLosses = rows.filter((x) => x.verdict === 'r2-lost' && freshKeys.has(`${x.run}|${x.tier}`) && !L.runs[x.run][x.tier].lossReported);
for (const x of newLosses) L.runs[x.run][x.tier].lossReported = now;
const newGaps = rows.filter((x) => x.gaps?.some((g) => !g.flaky) && !L.runs[x.run][x.tier].gapReported && !newLosses.includes(x));
for (const x of newGaps) L.runs[x.run][x.tier].gapReported = now;
await saveLedger(L, { etag });
const count = (v) => rows.filter((x) => x.verdict === v).length;
log(`old line ${gone ? UNREACHABLE : `@${sha.slice(0, 8)}`} · ${docs.length} run documents · ${fresh.length} tier records new/changed · ${removed} runs pruned`);
log(`last 24 h: ${rows.length} run×tier · same ${count('same')} · R2 more ${count('r2-more')} · R2 lost ${count('r2-lost')} · only old ${count('old-only')} · only R2 ${count('r2-only')}`);
for (const x of rows.filter((r) => r.verdict === 'r2-lost')) log(`  R2 lost ${x.run} ${x.tier}: ${x.lost.join('; ')}${x.evidence ? ` (${x.evidence})` : ''}`);
for (const x of newLosses) console.log(`::error title=point sources::R2 lost source files in ${x.run} ${x.tier}: ${x.lost.join('; ')}`);
for (const x of rows.filter((r) => r.gaps)) log(`  short ${x.run} ${x.tier}: ${x.gaps.map(gapText).join('; ')}`);
for (const x of newGaps) console.log(`::error title=point sources::${x.run} ${x.tier} short of its usual sources: ${x.gaps.filter((g) => !g.flaky).map(gapText).join('; ')}`);
if (!a['no-status']) {
  const status = { schema: 1, kind: 'point-sources', checkedAt: now, oldLine: gone ? null : sha, ...(gone ? { warn: [`${UNREACHABLE}: ${gone}`] } : {}), window: '24h', counts: { same: count('same'), r2More: count('r2-more'), r2Lost: count('r2-lost'), oldOnly: count('old-only'), r2Only: count('r2-only') }, newLosses: newLosses.map(({ run, tier, lost }) => ({ run, tier, lost })), newGaps: newGaps.map(({ run, tier, gaps }) => ({ run, tier, gaps })), rows };
  await r2.put('_status/point-sources.json', JSON.stringify(status, null, 1) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
}
log(`Class A ${r2.stats.classA}, Class B ${r2.stats.classB}`);
process.exit(newLosses.length || newGaps.length ? 1 : 0);
