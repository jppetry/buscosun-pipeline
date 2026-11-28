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

const { values: a } = parseArgs({ options: { products: { type: 'string', default: 'seed' }, sample: { type: 'string', default: '0' }, 'no-status': { type: 'boolean', default: false }, 'key-prefix': { type: 'string', default: '' }, slots: { type: 'string', default: '3' } } });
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

/** Old-line tree under `prefixes`: { path: gitBlobSha1 } (tree only, blobless depth-1, no file contents). */
function oldTree(prefixes, branch = 'main') {
  const dir = mkdtempSync(join(tmpdir(), 'cmp-'));
  const g = (args) => execFileSync('git', ['-c', 'credential.helper=', ...args], { cwd: dir, encoding: 'utf8', maxBuffer: 256 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  g(['init', '-q']);
  g(['fetch', '-q', '--depth=1', '--filter=blob:none', OLD_REPO, SHAS[branch]]);
  const out = {};
  for (const line of g(['ls-tree', '-r', SHAS[branch], '--', ...prefixes.map((p) => p.replace(/\/$/, ''))]).split('\n')) {
    const m = /^\d+ blob ([0-9a-f]{40})\t(.+)$/.exec(line);
    if (m) out[m[2]] = m[1];
  }
  return out;
}
const gitBlobSha = (buf) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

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

// radar: byte equality of path-unique products for the newest N slots both lines hold. R2 bytes via S3 GET,
// old-line bytes via their git blob sha1 (from the tree — no download from GitHub).
const RADAR_SERIES = [
  [/^radar\/rv\/composite_rv_(\d{8}_\d{4})\.tar$/, () => 'rv-tar'],
  [/^radar\/img\/v1\/([^/]+)\/([^/]+)\/[^/]+\.png$/, (m) => `img/${m[1]}`, (m) => m[2]],
  [/^road\/v1\/h24\/[^/]+\/([^/]+)\.json$/, () => 'road-h24'],
];
async function compareRadar(nSlots) {
  const m = await manifest.load('radar', KP);
  if (!m) return { ok: false, note: 'no manifest' };
  const old = oldTree(['radar', 'road/v1']);
  const classify = (p) => { for (const [re, ser, slot] of RADAR_SERIES) { const x = re.exec(p); if (x) return { series: ser(x), slot: slot ? slot(x) : x[1] }; } return null; };
  const bySeries = {};
  for (const [side, keys] of [['old', Object.keys(old)], ['r2', Object.keys(m.files)]]) for (const p of keys) {
    const c = classify(p); if (!c) continue;
    const s = ((bySeries[c.series] ??= {})[c.slot] ??= { old: new Set(), r2: new Set() });
    s[side].add(p);
  }
  const res = {};
  let ok = true;
  for (const [series, slots] of Object.entries(bySeries).sort()) {
    const common = Object.keys(slots).filter((k) => slots[k].old.size && slots[k].r2.size).sort().slice(-nSlots);
    const r = { slots: common, files: 0, equal: 0, differ: [], onlyOld: [], onlyR2: [] };
    const both = [];
    for (const k of common) {
      for (const p of slots[k].old) (slots[k].r2.has(p) ? both : r.onlyOld).push(p);
      for (const p of slots[k].r2) if (!slots[k].old.has(p)) r.onlyR2.push(p);
    }
    const { errors } = await r2.parallel(both, 16, async (p) => {
      const o = await r2.get(KP + p);
      r.files++;
      if (o && gitBlobSha(o.body) === old[p]) r.equal++; else r.differ.push(p);
    });
    for (const e of errors) r.differ.push(`${e.item} (${e.error.message})`);
    if (r.differ.length || r.onlyOld.length || r.onlyR2.length) ok = false;
    log(`radar ${series}: ${common.length} slots (${common[0] ?? '—'}…${common.at(-1) ?? '—'}), ${r.equal}/${r.files} identical, ${r.differ.length} differ, ${r.onlyOld.length} only old, ${r.onlyR2.length} only R2`);
    res[series] = { ...r, differ: r.differ.slice(0, 20), onlyOld: r.onlyOld.slice(0, 20), onlyR2: r.onlyR2.slice(0, 20), nDiffer: r.differ.length, nOnlyOld: r.onlyOld.length, nOnlyR2: r.onlyR2.length };
  }
  return { ok, series: res };
}

// obs: same stamp → same value. Structure and values, not bytes (builtAt and timing differ between the lines).
async function compareObs() {
  const product = loadProduct('obs');
  const m = await manifest.load('obs', KP);
  if (!m) return { ok: false, note: 'no manifest' };
  const both = async (p) => { const [ob, nb] = await Promise.all([fetchBuf(oldUrl(p)), r2.get(KP + p)]); return [ob && JSON.parse(ob), nb && JSON.parse(nb.body)]; };
  const out = { series: {}, latest: null };
  let ok = true;
  for (const p of Object.keys(m.files).filter((k) => k.startsWith('obs/v1/series/')).sort()) {
    const [o, n] = await both(p);
    if (!o || !n) { out.series[p] = { ok: false, note: 'missing' }; ok = false; continue; }
    const step = o.step === 'P1D' ? 86_400_000 : Number(/PT(\d+)M/.exec(o.step)?.[1] ?? 10) * 60_000;
    const cells = (d) => { const map = new Map(); const t0 = Date.parse(d.t0); for (const [id, vars] of Object.entries(d.stations)) for (const [v, arr] of Object.entries(vars)) arr.forEach((x, i) => { if (x != null) map.set(`${id}|${v}|${t0 + i * step}`, x); }); return map; };
    const oc = cells(o), nc = cells(n);
    let common = 0, equal = 0; const diff = [];
    for (const [k, x] of oc) if (nc.has(k)) { common++; if (nc.get(k) === x) equal++; else if (diff.length < 10) diff.push(`${k}: ${x} vs ${nc.get(k)}`); }
    const r = { ok: common > 0 && equal === common, common, equal, onlyOld: oc.size - common, onlyR2: nc.size - common, t0: [o.t0, n.t0], diff };
    if (!r.ok) ok = false;
    out.series[p] = r;
    log(`obs ${p.slice(14)}: ${equal}/${common} common values equal · only old ${r.onlyOld}, only R2 ${r.onlyR2}`);
  }
  const [o, n] = await both('obs/v1/latest.json');
  let same = 0, equal = 0; const diff = [];
  for (const [id, e] of Object.entries(o.stations)) {
    const f = n.stations[id];
    if (!f || !e.t || f.t !== e.t) continue;
    same++;
    if (JSON.stringify(e.v) === JSON.stringify(f.v)) equal++; else if (diff.length < 10) diff.push(id);
  }
  out.latest = { ok: same > 0 && equal === same, stationsOld: Object.keys(o.stations).length, stationsR2: Object.keys(n.stations).length, sameStamp: same, equal, diff, builtAt: [o.builtAt, n.builtAt] };
  if (!out.latest.ok) ok = false;
  log(`obs latest: ${equal}/${same} stations with the same stamp have equal values · stations old ${out.latest.stationsOld}, R2 ${out.latest.stationsR2}`);
  void product;
  return { ok, ...out };
}

const report = { schema: 1, checkedAt: new Date().toISOString(), oldLine: SHAS, products: {} };
for (const p of a.products.split(',').filter(Boolean)) report.products[p] = p === 'seed' ? await compareSeed(Number(a.sample)) : p === 'radar' ? await compareRadar(Number(a.slots)) : p === 'obs' ? await compareObs() : await compareProduct(p);
report.ok = Object.values(report.products).every((r) => r.ok);
if (!a['no-status'] && !KP) await r2.put('_status/compare.json', JSON.stringify(report, null, 1) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
log(`${report.ok ? 'OK' : 'DIFFERENCES'} · Class A ${r2.stats.classA}, Class B ${r2.stats.classB}`);
process.exit(report.ok ? 0 : 1);
