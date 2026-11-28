#!/usr/bin/env node
// compare --products seed,citytemp [--sample N] [--no-status] [--key-prefix _dry/ (products only)]
// R2 line ↔ old line. Reads R2 through the public CDN (what the app would read) and the old line
// through raw.githubusercontent.com at the current main/glacier SHA (anonymous, read-only).
//   seed:     sha256 of R2 object == manifest sha; == old line's current bytes (drift is reported)
//   products: every old-line key under the product prefixes exists in R2; per file a mode from
//             products/<p>.json `compare`: `sha` (byte-identical) or a schema comparer (timestamps
//             differ between the lines, design §12). Deviations listed in `compare.allow` pass.
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';
import { loadProduct, MUTABLE } from '../lib/cachePolicy.mjs';
import { headSha, OLD_REPO } from '../lib/oldline.mjs';

const { values: a } = parseArgs({ options: { products: { type: 'string', default: 'seed' }, sample: { type: 'string', default: '0' }, 'no-status': { type: 'boolean', default: false }, 'key-prefix': { type: 'string', default: '' } } });
const KP = a['key-prefix'];
const sha = (b) => createHash('sha256').update(b).digest('hex');
const log = (m) => console.log(`[compare] ${m}`);
const SHAS = { main: headSha('main'), glacier: headSha('glacier') };

async function fetchBuf(url) {
  for (let i = 1; i <= 3; i++) {
    try {
      const res = await fetch(url, { headers: { 'accept-encoding': 'identity' }, signal: AbortSignal.timeout(30_000) });
      if (res.status === 404) return null;
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      if (res.status < 500 && res.status !== 429) throw new Error(`HTTP ${res.status}`);
    } catch (e) { if (i === 3) throw e; }
    await new Promise((r) => setTimeout(r, 1000 * i));
  }
  throw new Error(`fetch failed: ${url}`);
}
const oldUrl = (p, branch = 'main') => `https://raw.githubusercontent.com/jppetry/buscosun-data/${SHAS[branch]}/${p.split('/').map(encodeURIComponent).join('/')}`;
const cdn = (p) => fetchBuf(r2.publicUrl(KP + p));

/** Old-line key list under `prefixes` (tree only, blobless depth-1, no file contents). */
function oldKeys(prefixes, branch = 'main') {
  const dir = mkdtempSync(join(tmpdir(), 'cmp-'));
  const g = (args) => execFileSync('git', ['-c', 'credential.helper=', ...args], { cwd: dir, encoding: 'utf8', maxBuffer: 64 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  g(['init', '-q']);
  g(['fetch', '-q', '--depth=1', '--filter=blob:none', OLD_REPO, SHAS[branch]]);
  return g(['ls-tree', '-r', '--name-only', SHAS[branch], '--', ...prefixes.map((p) => p.replace(/\/$/, ''))]).split('\n').filter(Boolean);
}

// Schema comparers: return { ok, note }. Never compare clock-dependent fields byte-wise.
const COMPARERS = {
  citytemp(oldB, newB) {
    const o = JSON.parse(oldB), n = JSON.parse(newB);
    const problems = [];
    for (const k of ['schema', 'product', 'steps']) if (o[k] !== n[k]) problems.push(`${k} ${o[k]} ≠ ${n[k]}`);
    if (JSON.stringify(Object.keys(o)) !== JSON.stringify(Object.keys(n))) problems.push('top-level keys differ');
    if (o.engine?.name !== n.engine?.name || o.engine?.version !== n.engine?.version) problems.push(`engine ${o.engine?.name} ≠ ${n.engine?.name}`);
    const oc = Object.keys(o.cities).sort(), nc = Object.keys(n.cities).sort();
    if (JSON.stringify(oc) !== JSON.stringify(nc)) problems.push(`cities ${oc.length} ≠ ${nc.length}`);
    if (Object.values(n.cities).some((v) => v.length !== n.steps)) problems.push('series length ≠ steps');
    const dt = (n.t0Ms - o.t0Ms) / 3.6e6;
    const sameRuns = JSON.stringify(o.engine.runs) === JSON.stringify(n.engine.runs);
    let maxD = null, meanD = null;
    if (dt === 0) {
      const ds = [];
      for (const c of oc) if (n.cities[c]) o.cities[c].forEach((v, i) => { const w = n.cities[c][i]; if (v != null && w != null) ds.push(Math.abs(v - w) / 10); });
      maxD = Math.max(0, ...ds); meanD = ds.length ? ds.reduce((s, x) => s + x, 0) / ds.length : 0;
    }
    if (Math.abs(dt) > 1) problems.push(`t0 differs by ${dt} h`);
    const note = `t0 Δ ${dt} h · runs ${sameRuns ? 'same' : `old ${JSON.stringify(o.engine.runs)} new ${JSON.stringify(n.engine.runs)}`} · anchored ${o.engine.anchored}/${n.engine.anchored}` + (maxD != null ? ` · |ΔT| mean ${meanD.toFixed(2)} max ${maxD.toFixed(1)} K` : '') + ` · issued old ${o.issuedAt} new ${n.issuedAt}`;
    return { ok: problems.length === 0, note: problems.length ? `${problems.join('; ')} · ${note}` : note };
  },
};

async function compareSeed(sample) {
  const m = await manifest.load('seed');
  const product = loadProduct('seed');
  let keys = Object.keys(m.files).sort();
  if (sample > 0) keys = keys.sort(() => Math.random() - 0.5).slice(0, sample);
  const res = { checked: keys.length, match: 0, r2Bad: [], drift: [], driftOwned: [] };
  const owner = (p) => Object.entries(product.ownedBy ?? {}).find(([pre]) => p.startsWith(pre))?.[1];
  const { errors } = await r2.parallel(keys, 16, async (p) => {
    const branch = product.branches.glacier.some((g) => p.startsWith(g)) ? 'glacier' : 'main';
    const [nb, ob] = await Promise.all([cdn(p), fetchBuf(oldUrl(p, branch))]);
    if (!nb || sha(nb) !== m.files[p][0]) return res.r2Bad.push(p);
    // Old line changed the file since the seed SHA. For paths a cron product owns, that is expected
    // until the product is ported (its bootstrap refreshes them); otherwise it is a real drift.
    if (!ob || sha(ob) !== m.files[p][0]) { if (owner(p)) res.driftOwned.push(`${p} (${owner(p)})`); else res.drift.push(p); return; }
    res.match++;
  });
  for (const e of errors) res.r2Bad.push(`${e.item} (${e.error.message})`);
  log(`seed: ${res.checked} checked, ${res.match} identical, ${res.r2Bad.length} wrong in R2, ${res.drift.length} changed in old line since seed, ${res.driftOwned.length} refreshed by their cron product (expected until ported)`);
  for (const p of [...res.r2Bad, ...res.drift].slice(0, 10)) log(`  ${p}`);
  return { ...res, ok: res.r2Bad.length === 0 && res.drift.length === 0, r2Bad: res.r2Bad.slice(0, 50), drift: res.drift.slice(0, 50), driftOwned: res.driftOwned.slice(0, 50) };
}

async function compareProduct(name) {
  const product = loadProduct(name);
  const m = await manifest.load(name, KP);
  if (!m) return { ok: false, note: 'no manifest' };
  const keys = oldKeys(product.prefixes);
  const missing = keys.filter((k) => !m.files[k]);
  const extra = Object.keys(m.files).filter((k) => !keys.includes(k));
  const files = {};
  let ok = missing.length === 0;
  for (const [p, mode] of Object.entries(product.compare ?? {})) {
    const [ob, nb] = await Promise.all([fetchBuf(oldUrl(p)), cdn(p)]);
    if (!ob || !nb) { files[p] = { ok: false, note: `${!ob ? 'missing in old line' : ''}${!nb ? ' missing in R2' : ''}` }; ok = false; continue; }
    const allowed = (product.compareAllow ?? {})[p];
    const r = mode === 'sha' ? { ok: sha(ob) === sha(nb), note: sha(ob) === sha(nb) ? 'identical' : `sha differs (${ob.length} vs ${nb.length} B)` } : COMPARERS[mode](ob, nb);
    if (!r.ok && allowed) { r.ok = true; r.note += ` · allowed: ${allowed}`; }
    files[p] = r;
    if (!r.ok) ok = false;
    log(`${name}: ${p} ${r.ok ? 'ok' : 'DIFF'} — ${r.note}`);
  }
  log(`${name}: old line ${keys.length} keys, ${missing.length} missing in R2, ${extra.length} only in R2 · manifest updated ${m.updated}`);
  return { ok, oldKeys: keys.length, missing, extra, manifestUpdated: m.updated, run: m.run, files };
}

const report = { schema: 1, checkedAt: new Date().toISOString(), oldLine: SHAS, products: {} };
for (const p of a.products.split(',').filter(Boolean)) report.products[p] = p === 'seed' ? await compareSeed(Number(a.sample)) : await compareProduct(p);
report.ok = Object.values(report.products).every((r) => r.ok);
if (!a['no-status'] && !KP) await r2.put('_status/compare.json', JSON.stringify(report, null, 1) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
log(`${report.ok ? 'OK' : 'DIFFERENCES'} · Class A ${r2.stats.classA}, Class B ${r2.stats.classB}`);
process.exit(report.ok ? 0 : 1);
