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
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';
import { gitBlobSha } from '../lib/manifest.mjs';
import { loadProduct, MUTABLE, globRe } from '../lib/cachePolicy.mjs';
import { headSha, OLD_REPO } from '../lib/oldline.mjs';

const { values: a } = parseArgs({ options: { products: { type: 'string', default: 'seed' }, sample: { type: 'string', default: '0' }, 'no-status': { type: 'boolean', default: false }, 'key-prefix': { type: 'string', default: '' }, slots: { type: 'string', default: '3' }, full: { type: 'boolean', default: false }, dump: { type: 'string', default: '' } } });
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

// Generic product compare (every cron product).
//   Paths are grouped into series: each path segment with ≥ 8 digits (run, day, slot) is the slot, the rest the series.
//   - slots both lines hold: every path on both sides; path-unique files byte-equal (git blob sha1 from the old tree vs
//     the R2 manifest — no download), fixed-path files by structure and values (JSON without clock keys) or sha
//   - slots only one line holds, older/newer than everything the other line holds of that series: timing (the
//     lines run minutes apart or retention ran at another moment) — reported, not a failure
//   - slots only one line holds inside the other line's range, or fixed paths on one side only: missing → failure
// `compareAllow` (glob → reason) in products/<p>.json turns a listed difference into an explained one (deviations.md).
const DEFAULT_IGNORE = ['updatedAt', 'builtAt', 'generated', 'generatedAt', 'issuedAt', 'checkedAt', 'job', 'commit'];
const seriesOf = (p) => {
  const slot = [];
  const series = p.split('/').map((s) => (/\d{8}/.test(s) ? (slot.push(s), '*') : s)).join('/');
  return slot.length ? { series, slot: slot.join('/') } : null;
};
function strip(v, ignore, unordered = false) {
  // unordered: lists compared as multisets (producers that work items in parallel append in completion order)
  if (Array.isArray(v)) { const a = v.map((x) => strip(x, ignore, unordered)); return unordered ? a.map((x) => JSON.stringify(x)).sort().map((x) => JSON.parse(x)) : a; }
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().filter((k) => !ignore.has(k)).map((k) => [k, strip(v[k], ignore, unordered)]));
  return v;
}
function firstDiff(a, b, path = '') {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = firstDiff(a[k], b[k], `${path}.${k}`); if (d) return d; }
  }
  return `${path || '.'}: ${JSON.stringify(a)?.slice(0, 60)} vs ${JSON.stringify(b)?.slice(0, 60)}`;
}
// JSON documents, also gzipped and JSON Lines (road-vs forcing/state/shadow): compared by structure and values.
const isDoc = (p) => /\.jsonl?(\.gz)?$/.test(p);
function parseDoc(buf, p) {
  const text = (p.endsWith('.gz') ? gunzipSync(buf) : buf).toString('utf8');
  return /\.jsonl(\.gz)?$/.test(p) ? text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : JSON.parse(text);
}
async function oldBuf(p, branch) { return fetchBuf(oldUrl(p, branch)); }
async function r2Buf(p) { const o = await r2.get(KP + p); return o?.body ?? null; }

export async function compareFiles(name, { product, m, old, branch = 'main', quiet = false }) {
  const policy = (await import('../lib/cachePolicy.mjs')).policyFor(product);
  const allow = Object.entries(product.compareAllow ?? {}).map(([g, why]) => [globRe(g), why]);
  const allowed = (p) => allow.find(([re]) => re.test(p))?.[1];
  // `compareAllowFields` {glob: {fields: [...], why}}: these keys (anywhere in the document) may differ for the stated reason;
  // the document is explained only if it is equal without them — any other difference still counts.
  const allowF = Object.entries(product.compareAllowFields ?? {}).map(([g, x]) => [globRe(g), new Set(x.fields), x.why]);
  const ignore = new Set([...(product.compareIgnore ?? []), ...DEFAULT_IGNORE]);
  const res = { equal: 0, timingOnly: 0, explained: [], differ: [], missing: [], extra: [], rolled: { onlyOld: 0, onlyR2: 0 }, checked: 0 };
  const r2Keys = Object.keys(m.files);
  // Series bookkeeping
  const ser = {};
  for (const [side, keys] of [['old', Object.keys(old)], ['r2', r2Keys]]) for (const p of keys) {
    const s = seriesOf(p);
    if (s) ((ser[s.series] ??= { old: new Set(), r2: new Set() })[side]).add(s.slot);
  }
  const inRange = (p, otherSide) => {
    const s = seriesOf(p); if (!s) return true;
    const slots = [...(ser[s.series]?.[otherSide] ?? [])].sort();
    if (!slots.length) return false;
    if (ser[s.series][otherSide].has(s.slot)) return true;
    return s.slot > slots[0] && s.slot < slots.at(-1);
  };
  // `compareRunPairs` {dir, re}: run directories named after the moment of the run (road-fc: minute) differ in name
  // between the lines. Pair them by rank (newest ↔ newest) and compare the files inside by structure and values.
  const skip = new Set();
  const pairs = [];
  // `dir` may hold `*` (one segment): every concrete directory it matches is paired on its own (glacier season/<y>/<region>).
  const pairSpecs = [];
  for (const spec of [product.compareRunPairs ?? []].flat()) {
    if (!spec.dir.includes('*')) { pairSpecs.push(spec); continue; }
    const depth = spec.dir.split('/').length, dre = globRe(spec.dir);
    const dirs = new Set([...Object.keys(old), ...r2Keys].map((k) => k.split('/').slice(0, depth).join('/')).filter((d) => dre.test(d)));
    for (const d of dirs) pairSpecs.push({ dir: d, re: spec.re });
  }
  for (const { dir, re } of pairSpecs) {
    const runRe = new RegExp(re);
    const runOf = (p) => (p.startsWith(`${dir}/`) ? p.slice(dir.length + 1).split('/')[0] : null);
    const runsOf = (keys) => [...new Set(keys.map(runOf).filter((r) => r && runRe.test(r)))].sort().reverse();
    const oRuns = runsOf(Object.keys(old)), nRuns = runsOf(r2Keys);
    for (const p of [...Object.keys(old), ...r2Keys]) { const r = runOf(p); if (r && runRe.test(r)) skip.add(p); }
    const n = Math.min(oRuns.length, nRuns.length);
    for (let i = 0; i < n; i++) {
      const o = oRuns[i], w = nRuns[i];
      const oFiles = Object.keys(old).filter((p) => runOf(p) === o), wFiles = new Set(r2Keys.filter((p) => runOf(p) === w));
      for (const p of oFiles) {
        const q = `${dir}/${w}${p.slice(dir.length + 1 + o.length)}`;
        if (wFiles.has(q)) { pairs.push([p, q]); wFiles.delete(q); } else res.missing.push(`${p} (run pair ${o}↔${w})`);
      }
      for (const q of wFiles) res.extra.push(`${q} (run pair ${o}↔${w})`);
    }
    res.rolled.onlyOld += oRuns.slice(n).length;
    res.rolled.onlyR2 += nRuns.slice(n).length;
    (res.runPairs ??= []).push(...oRuns.slice(0, n).map((o, i) => `${dir}/${o}↔${nRuns[i]}`));
  }
  // `compareInputs` [dotted paths]: where a document names the inputs it was computed from (e.g. road-fc `engine.runs`),
  // other inputs explain other values (one line read a newer slot); only equal inputs with other values are a difference.
  const inputsOf = (doc) => (product.compareInputs ?? []).map((k) => JSON.stringify(k.split('.').reduce((v, s) => v?.[s], doc)));
  // `compareUpstream` [{key, doc}]: the document names an upstream run (e.g. road-fc `engine.runs.t1` = a point run) by
  // id; the same id can hold other contents in the two lines (point: other source holdings). The upstream run document's
  // source signature (`sources` + per tier `net` files/absent) decides: different upstream inputs explain other values.
  const upCache = {};
  // `sig` [dotted keys]: compare these keys of the upstream document instead of the point signature (e.g. road hz `inputs`).
  const upSig = async (docPath, sigKeys = null) => (upCache[`${docPath}|${sigKeys}`] ??= (async () => {
    const [ob, nb] = await Promise.all([oldBuf(docPath, 'main').catch(() => null), fetchBuf(r2.publicUrl(KP + docPath)).catch(() => null)]);
    const sig = (b) => { try { const d = JSON.parse(b); if (sigKeys) return JSON.stringify(sigKeys.map((k) => k.split('.').reduce((v, x) => v?.[x], d))); return JSON.stringify({ s: d.sources, t: (d.tiers ?? []).map((t) => [t.id, Object.fromEntries(Object.entries(t.net ?? {}).map(([k, v]) => [k, [v.files, v.absent]]))]) }); } catch { return null; } };
    return [ob && sig(ob), nb && sig(nb)];
  })());
  const judge = async (label, o, n) => {
    const d = firstDiff(strip(o, ignore, !!product.compareUnordered), strip(n, ignore, !!product.compareUnordered));
    if (!d) { res.timingOnly++; return; }
    const io = inputsOf(o), inn = inputsOf(n);
    const k = io.findIndex((x, i) => x !== inn[i] && x !== undefined);
    if (k >= 0) { res.explained.push(`${label} (inputs differ: ${product.compareInputs[k]} ${io[k]?.slice(0, 50)} vs ${inn[k]?.slice(0, 50)})`); return; }
    for (const u of product.compareUpstream ?? []) {
      if (u.only && !new RegExp(u.only).test(label.split(' ')[0])) continue;
      const v = u.key.split('.').reduce((x, s) => x?.[s], o);
      if (!v) continue;
      const [a, b] = await upSig(u.doc.replace('$v', v), u.sig ?? null);
      if (a && b && a !== b) { res.explained.push(`${label} (upstream ${u.doc.replace('$v', v)} differs between the lines: other source holdings)`); return; }
    }
    const af = allowF.find(([re]) => re.test(label.split(' ')[0]));
    if (af) {
      const ign2 = new Set([...ignore, ...af[1]]);
      if (!firstDiff(strip(o, ign2, !!product.compareUnordered), strip(n, ign2, !!product.compareUnordered))) { res.explained.push(`${label} (${[...af[1]].join(', ')}: ${af[2]})`); return; }
    }
    const why = allowed(label.split(' ')[0]);
    (why ? res.explained : res.differ).push(why ? `${label} (${why})` : `${label} — ${d}`);
  };
  const binIn = product.compareBinInputs ? { ...product.compareBinInputs, re: new RegExp(product.compareBinInputs.re) } : null;
  const binDeferred = [];
  const both = [];
  for (const p of Object.keys(old)) {
    if (skip.has(p)) continue;
    if (m.files[p]) both.push(p);
    else if (inRange(p, 'r2')) (allowed(p) ? res.explained.push(`${p} (only old: ${allowed(p)})`) : res.missing.push(p));
    else res.rolled.onlyOld++;
  }
  for (const p of r2Keys) if (!old[p] && !skip.has(p)) {
    if (inRange(p, 'old')) (allowed(p) ? res.explained.push(`${p} (only R2: ${allowed(p)})`) : res.extra.push(p));
    else res.rolled.onlyR2++;
  }
  const { errors } = await r2.parallel(both, 16, async (p) => {
    res.checked++;
    const e = m.files[p];
    const immutable = policy(p).cacheControl !== MUTABLE;
    let g = e[3];
    if (immutable || !isDoc(p)) {
      if (!g) { const b = await r2Buf(p); g = b ? gitBlobSha(b) : null; }
      if (g === old[p]) { res.equal++; return; }
      if (!isDoc(p)) {
        if (binIn && binIn.re.test(p)) { binDeferred.push(p); return; }
        const why = allowed(p);
        (why ? res.explained : res.differ).push(why ? `${p} (${why})` : `${p} (bytes differ${immutable ? ', path-unique' : ''})`);
        return;
      }
    }
    if (g && g === old[p]) { res.equal++; return; }
    const [ob, nb] = await Promise.all([oldBuf(p, branch), r2Buf(p)]);
    if (!ob || !nb) { res.differ.push(`${p} (unreadable)`); return; }
    if (gitBlobSha(nb) === old[p]) { res.equal++; return; }
    let o, n;
    try { o = parseDoc(ob, p); n = parseDoc(nb, p); } catch { res.differ.push(`${p} (not JSON, bytes differ)`); return; }
    await judge(p, o, n);
  });
  for (const e of errors) res.differ.push(`${e.item} (${e.error.message})`);
  // `compareBinInputs` {re, doc, tier, field}: binary chunks (point cube) carry no inputs themselves; their run document
  // does (per tier `net`: source files fetched / absent at run time). Other source holdings explain other bytes.
  if (binDeferred.length) {
    const groups = {};
    for (const p of binDeferred) { const x = binIn.re.exec(p); (groups[`${x[1]}|${x[2]}`] ??= []).push(p); }
    for (const [key, files] of Object.entries(groups)) {
      const [run, tier] = key.split('|');
      const docPath = binIn.doc.replace('$1', run);
      const [ob, nb] = await Promise.all([oldBuf(docPath, branch), r2Buf(docPath)]);
      const pick = (b) => { try { const d = JSON.parse(b); const t = (d.tiers ?? []).find((x) => x.id === tier); return t?.[binIn.field] ?? null; } catch { return null; } };
      const norm = (net) => net && JSON.stringify(Object.fromEntries(Object.entries(net).map(([s, v]) => [s, { files: v.files, absent: v.absent }]).sort()));
      const a = norm(ob && pick(ob)), b = norm(nb && pick(nb));
      if (a && b && a !== b) {
        const diffs = Object.keys(JSON.parse(a)).filter((s) => JSON.stringify(JSON.parse(a)[s]) !== JSON.stringify(JSON.parse(b)[s] ?? null)).map((s) => `${s} ${JSON.parse(a)[s].files}/${JSON.parse(a)[s].absent} vs ${JSON.parse(b)[s]?.files}/${JSON.parse(b)[s]?.absent}`);
        const why = `inputs differ: source files/absent at run time — ${diffs.slice(0, 3).join('; ')}`;
        res.explained.push(...files.map((p) => `${p} (${why})`));
      } else for (const p of files) res.differ.push(`${p} (bytes differ, same source holdings)`);
    }
  }
  // paired runs: same relative file, other run name → equal bytes, or equal structure and values without clock keys
  const { errors: pe } = await r2.parallel(pairs, 8, async ([p, q]) => {
    res.checked++;
    const g = m.files[q][3];
    if (g && g === old[p]) { res.equal++; return; }
    const [ob, nb] = await Promise.all([oldBuf(p, branch), r2Buf(q)]);
    if (!ob || !nb) { res.differ.push(`${q} (unreadable)`); return; }
    if (gitBlobSha(nb) === old[p]) { res.equal++; return; }
    let o, n;
    try { o = parseDoc(ob, p); n = parseDoc(nb, q); } catch { res.differ.push(`${q} ↔ ${p} (not JSON, bytes differ)`); return; }
    await judge(`${q} ↔ ${p}`, o, n);
  });
  for (const e of pe) res.differ.push(`${e.item[1]} (${e.error.message})`);
  // `compareRelabel` {dir, re, stepMin}: a nowcast slot whose frames equal the previous slot's frames AT THE SAME LEADS
  // (git sha, no download) carries the previous run under a new stamp (INCA: the grid endpoint lags /metadata). Where only
  // the OLD line did that, R2's other bytes and missing frames are the correct ones → explained; where R2 did, or both, or
  // neither, the difference stays. Frames that are all one sha (dry) prove nothing.
  if (product.compareRelabel) {
    const rl = product.compareRelabel, re = new RegExp(rl.re);
    const prev = (st) => new Date(Date.UTC(+st.slice(0, 4), +st.slice(4, 6) - 1, +st.slice(6, 8), +st.slice(9, 11), +st.slice(11, 13)) - rl.stepMin * 60_000).toISOString().replace(/[-:]/g, '').slice(0, 13);
    const keysOld = Object.keys(old), keysR2 = Object.keys(m.files);
    const memo = {};
    const relabelled = (side, st) => (memo[`${side}|${st}`] ??= (() => {
      const sha = side === 'old' ? (k) => old[k] : (k) => m.files[k]?.[3];
      const dir = `${rl.dir}/${st}/`, pdir = `${rl.dir}/${prev(st)}/`;
      const frames = (side === 'old' ? keysOld : keysR2).filter((k) => k.startsWith(dir) && /\/f\d{3}\.png$/.test(k)).sort().slice(0, 4);
      if (!frames.length || new Set(frames.map(sha)).size < 2) return false;
      return frames.every((f) => { const a = sha(f), b = sha(pdir + f.slice(dir.length)); return a && b && a === b; });
    })());
    const judgeRel = (entry) => { const x = re.exec(entry); return x && relabelled('old', x[1]) && !relabelled('r2', x[1]) ? x[1] : null; };
    const keep = [];
    for (const e of res.differ) { const st = judgeRel(e); if (st) res.explained.push(`${e} (old line relabelled the run before ${st}; R2 refused it, INCA_CHECK_REFTIME)`); else keep.push(e); }
    res.differ = keep;
    const keepM = [];
    for (const e of res.missing) { const st = judgeRel(e); if (st) res.explained.push(`${e} (only old: frame of the relabelled run before ${st})`); else keepM.push(e); }
    res.missing = keepM;
  }
  const ok = !res.missing.length && !res.extra.length && !res.differ.length;
  if (!quiet) {
    log(`${name}: ${res.checked} common · ${res.equal} byte-equal · ${res.timingOnly} equal except clock fields · ${res.explained.length} explained · ${res.differ.length} differ · ${res.missing.length} missing in R2 · ${res.extra.length} only in R2 · rolling-window edges: ${res.rolled.onlyOld} only old, ${res.rolled.onlyR2} only R2`);
    for (const x of [...res.differ, ...res.missing.map((p) => `missing ${p}`), ...res.extra.map((p) => `extra ${p}`)].slice(0, 12)) log(`  ${x}`);
  }
  return { ok, ...res, differ: a.dump ? res.differ : res.differ.slice(0, 50), missing: a.dump ? res.missing : res.missing.slice(0, 50), extra: res.extra.slice(0, 50), explained: a.dump ? res.explained : res.explained.slice(0, 50), nDiffer: res.differ.length, nMissing: res.missing.length, nExtra: res.extra.length, nExplained: res.explained.length };
}

async function compareProduct(name) {
  const product = loadProduct(name);
  const m = await manifest.load(name, KP);
  if (!m) return { ok: false, note: 'no manifest' };
  const branch = product.branch ?? 'main';
  const old = oldTree(product.prefixes, branch);
  for (const ex of product.exclude ?? []) { const re = globRe(ex); for (const p of Object.keys(old)) if (re.test(p)) delete old[p]; }
  const r = await compareFiles(name, { product, m, old, branch });
  // Named schema comparers (e.g. citytemp) for files whose content is clock-dependent beyond single keys.
  const files = {};
  for (const [p, mode] of Object.entries(product.compare ?? {})) {
    if (mode === 'sha') continue;
    const [ob, nb] = await Promise.all([fetchBuf(oldUrl(p, branch)), cdn(p)]);
    if (!ob || !nb) { files[p] = { ok: false, note: `${!ob ? 'missing in old line' : ''}${!nb ? ' missing in R2' : ''}` }; continue; }
    const x = COMPARERS[mode](ob, nb);
    files[p] = x;
    log(`${name}: ${p} ${x.ok ? 'ok' : 'DIFF'} — ${x.note}`);
    // The schema comparer is the authority for this file: drop a generic "differs" for it.
    const i = r.differ.findIndex((d) => d.startsWith(`${p} `)); if (i >= 0 && x.ok) { r.differ.splice(i, 1); r.nDiffer--; r.timingOnly++; }
  }
  const ok = r.nMissing === 0 && r.nExtra === 0 && r.nDiffer === 0 && Object.values(files).every((f) => f.ok);
  return { ...r, ok, manifestUpdated: m.updated, run: m.run, files };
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
    // value equality: the key order of `v` follows the order the sources answered in (not a value)
    const canon = (v) => JSON.stringify(v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v);
    if (canon(e.v) === canon(f.v)) equal++; else if (diff.length < 10) diff.push(id);
  }
  out.latest = { ok: same > 0 && equal === same, stationsOld: Object.keys(o.stations).length, stationsR2: Object.keys(n.stations).length, sameStamp: same, equal, diff, builtAt: [o.builtAt, n.builtAt] };
  if (!out.latest.ok) ok = false;
  log(`obs latest: ${equal}/${same} stations with the same stamp have equal values · stations old ${out.latest.stationsOld}, R2 ${out.latest.stationsR2}`);
  void product;
  return { ok, ...out };
}

// --full: the whole key space of buscosun-data (main + glacier at the SHAs read at start) against R2. Every old-line path
// is assigned to the product (or the seed) that owns it and compared with that product's rules; a path no product and no
// seed covers is "unowned" and counts as missing. Infrastructure (.github/, scripts/, .gitattributes) never goes to R2.
const INFRA = [/^\.github\//, /^scripts\//, /^\.gitattributes$/];
async function compareFull() {
  const { readdirSync, readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const dir = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'products');
  const products = readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'live.json').map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
  const covers = (pre, x) => (pre.endsWith('/') ? x.startsWith(pre) : x === pre);
  const trees = { main: oldTree(['.'], 'main'), glacier: oldTree(['glacier'], 'glacier') };
  const seed = products.find((p) => p.name === 'seed');
  const seedOwned = Object.keys(seed.ownedBy ?? {});
  const seedHas = (p) => seed.prefixes.some((x) => covers(x, p)) && !seedOwned.some((o) => p.startsWith(o)) && !(seed.exclude ?? []).some((g) => globRe(g).test(p));
  const out = { totals: { old: 0, equal: 0, timingOnly: 0, explained: 0, differ: 0, missing: 0, rolled: 0 }, products: {}, unowned: [] };
  const assigned = new Set();
  // seed (both branches): bytes vs the old tree
  const sm = await manifest.load('seed');
  const seedPaths = [...Object.keys(trees.main).filter(seedHas).map((p) => ['main', p]), ...Object.keys(trees.glacier).filter(seedHas).map((p) => ['glacier', p])];
  const sr = { equal: 0, differ: [], missing: [] };
  await r2.parallel(seedPaths, 16, async ([b, p]) => {
    assigned.add(`${b}:${p}`);
    if (!sm?.files[p]) return sr.missing.push(p);
    let g = sm.files[p][3];
    if (!g) { const o = await r2.get(p); g = o ? gitBlobSha(o.body) : null; }
    (g === trees[b][p] ? sr.equal++ : sr.differ.push(p));
  });
  out.products.seed = { old: seedPaths.length, equal: sr.equal, differ: sr.differ.slice(0, 30), missing: sr.missing.slice(0, 30), nDiffer: sr.differ.length, nMissing: sr.missing.length };
  Object.assign(out.totals, { old: out.totals.old + seedPaths.length, equal: out.totals.equal + sr.equal, differ: out.totals.differ + sr.differ.length, missing: out.totals.missing + sr.missing.length });
  log(`full seed: ${seedPaths.length} old · ${sr.equal} equal · ${sr.differ.length} differ · ${sr.missing.length} missing`);
  for (const product of products.filter((p) => p.name !== 'seed' && p.prefixes)) {
    const branch = product.branch ?? 'main';
    const ex = (product.exclude ?? []).map(globRe);
    const old = {};
    for (const [p, s] of Object.entries(trees[branch])) {
      if (assigned.has(`${branch}:${p}`) || !product.prefixes.some((x) => covers(x, p)) || ex.some((re) => re.test(p))) continue;
      old[p] = s; assigned.add(`${branch}:${p}`);
    }
    const n = Object.keys(old).length;
    const m = await manifest.load(product.name);
    if (!m) {
      out.products[product.name] = { old: n, note: 'not on R2 yet (no manifest)', missing: n };
      out.totals.old += n; out.totals.missing += n;
      log(`full ${product.name}: ${n} old · NOT ON R2`);
      continue;
    }
    let r;
    if (product.name === 'obs') {
      const o = await compareObs();
      // value equality per file is the obs rule (timing appends values); a file present on both sides with equal common values counts as equal
      const files = Object.keys(old);
      const bad = files.filter((p) => !m.files[p]);
      r = { checked: files.length - bad.length, equal: o.ok ? files.length - bad.length : 0, timingOnly: 0, nExplained: 0, nDiffer: o.ok ? 0 : files.length - bad.length, nMissing: bad.length, missing: bad, rolled: { onlyOld: 0, onlyR2: 0 }, differ: o.ok ? [] : ['obs value comparison failed (see obs)'] };
    } else r = await compareFiles(product.name, { product, m, old, branch, quiet: true });
    const rolledOld = r.rolled?.onlyOld ?? 0;
    out.products[product.name] = { old: n, equal: r.equal, timingOnly: r.timingOnly, explained: r.nExplained, differ: r.nDiffer, missing: r.nMissing, rolledOld, samples: { differ: (r.differ ?? []).slice(0, 10), missing: (r.missing ?? []).slice(0, 10), explained: (r.explained ?? []).slice(0, 5) } };
    if (a.dump) dumpAll[product.name] = { differ: r.differ ?? [], missing: r.missing ?? [], explained: r.explained ?? [] };
    out.totals.old += n; out.totals.equal += r.equal; out.totals.timingOnly += r.timingOnly; out.totals.explained += r.nExplained;
    out.totals.differ += r.nDiffer; out.totals.missing += r.nMissing; out.totals.rolled += rolledOld;
    log(`full ${product.name}: ${n} old · ${r.equal} byte-equal · ${r.timingOnly} equal except clock fields · ${r.nExplained} explained · ${r.nDiffer} differ · ${r.nMissing} missing · ${rolledOld} outside R2's window (timing)`);
    for (const x of [...(r.differ ?? []).slice(0, 4), ...(r.missing ?? []).slice(0, 3).map((p) => `missing ${p}`)]) log(`    ${x}`);
  }
  for (const b of ['main', 'glacier']) for (const p of Object.keys(trees[b])) if (!assigned.has(`${b}:${p}`) && !INFRA.some((re) => re.test(p))) out.unowned.push(`${b}:${p}`);
  out.totals.old += out.unowned.length; out.totals.missing += out.unowned.length;
  log(`full: unowned ${out.unowned.length}${out.unowned.length ? ` (${out.unowned.slice(0, 5).join(', ')})` : ''}`);
  log(`full TOTAL: ${out.totals.old} old-line paths · equal ${out.totals.equal + out.totals.timingOnly} (bytes ${out.totals.equal}, clock fields only ${out.totals.timingOnly}) · explained ${out.totals.explained} · rolling-window timing ${out.totals.rolled} · differ ${out.totals.differ} · missing ${out.totals.missing}`);
  out.ok = out.totals.differ === 0 && out.totals.missing === 0;
  return out;
}

const dumpAll = {};
const report = { schema: 1, checkedAt: new Date().toISOString(), oldLine: SHAS, products: {} };
if (a.full) a.products = 'full';
for (const p of a.products.split(',').filter(Boolean)) report.products[p] = p === 'full' ? await compareFull() :p === 'seed' ? await compareSeed(Number(a.sample)) : p === 'radar' ? await compareRadar(Number(a.slots)) : p === 'obs' ? await compareObs() : await compareProduct(p);
report.ok = Object.values(report.products).every((r) => r.ok);
if (a.dump) (await import('node:fs')).writeFileSync(a.dump, JSON.stringify(dumpAll, null, 1));
// Dry runs keep their report under the scratch prefix (drop removes manifest keys only), so a red dry run can be read back.
if (!a['no-status']) await r2.put(KP ? `${KP}_status/compare-${a.products.replace(/,/g, '+')}.json` : '_status/compare.json',JSON.stringify(report, null, 1) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
log(`${report.ok ? 'OK' : 'DIFFERENCES'} · Class A ${r2.stats.classA}, Class B ${r2.stats.classB}`);
process.exit(report.ok ? 0 : 1);
