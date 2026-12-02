#!/usr/bin/env node
// input-check --ledger <name> --run <id> --log <INPUT_LOG> [--key-prefix _dry/] [--cube <dir> --old-tree <file>]
// input-check --snapshot <file> --cube-prefixes point/,…     (start of the job: blob hashes of the old line's tree, no contents)
// A comparison tool: an unreachable old line is a warning, nothing is recorded and the job goes on.
// After a producer run with INPUT_LOG set (lib/data-base.mjs): every cross-read the producer took from R2 instead of the
// old line, held against the old line's bytes of the same path at the ref it asked for (main/glacier: the current head).
//   differ          path-unique inputs (immutable by their product's policy) whose bytes differ: the old line's run read
//                   other bytes under the same name — a proven input difference
//   differMutable   fixed-path inputs (pointers, latest, status) that differ now; the old line's run read them minutes
//                   apart, so this names a likely, not a proven, difference
//   oldMissing      paths the old line does not hold (R2 newer or the old line pruned them)
// Live runs record the result under `runs["<id>"]` of `_pipeline/ledger/<name>.json` (lib/ledger.mjs; kept 5 days);
// `compare` (`compareRunLedger`) explains the run's other values with it. Dry runs only log. Never fails the job.
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import * as r2 from '../lib/r2.mjs';
import { policyFor, IMMUTABLE } from '../lib/cachePolicy.mjs';
import { lsTree, rawUrl, reachable, warnUnreachable } from '../lib/oldline.mjs';
import { loadLedger, saveLedger, prune } from '../lib/ledger.mjs';

const { values: a } = parseArgs({ options: { ledger: { type: 'string' }, run: { type: 'string' }, log: { type: 'string' }, 'key-prefix': { type: 'string', default: '' }, cube: { type: 'string' }, 'old-tree': { type: 'string' }, snapshot: { type: 'string' }, 'cube-prefixes': { type: 'string', default: '' } } });
const say = (m) => console.log(`[input-check] ${m}`);
const prefixes = a['cube-prefixes'].split(',').filter(Boolean);
if (a.snapshot) {
  const r = reachable(['main']);
  try {
    if (!r.ok) throw new Error(r.why);
    const files = lsTree({ dir: mkdtempSync(join(tmpdir(), 'ic-')), sha: r.shas.main, prefixes });
    writeFileSync(a.snapshot, JSON.stringify({ sha: r.shas.main, files }));
    say(`old line @${r.shas.main.slice(0, 8)}: ${Object.keys(files).length} files noted`);
  } catch (e) { warnUnreachable('input-check', String(e.stderr || e.message).trim().split('\n')[0].slice(0, 160)); }
  process.exit(0);
}
if (!a.ledger || !a.log) { console.error('usage: input-check --ledger <name> --run <id> --log <file>'); process.exit(2); }
if (!/^\d{10}$/.test(a.run ?? '')) { say(`no run id (${a.run || '—'}) — nothing recorded`); process.exit(0); }
if (!existsSync(a.log)) say('no input log — the producer read nothing from R2 over HTTP');

const P = join(fileURLToPath(new URL('..', import.meta.url)), 'products');
const products = readdirSync(P).filter((f) => f.endsWith('.json') && f !== 'live.json').map((f) => JSON.parse(readFileSync(join(P, f), 'utf8')));
const covers = (pre, x) => (pre.endsWith('/') ? x.startsWith(pre) : x === pre);
const pathUnique = (p) => {
  const owner = products.find((x) => x.name !== 'static' && (x.prefixes ?? []).some((pre) => covers(pre, p)));
  try { return owner ? policyFor(owner)(p).cacheControl === IMMUTABLE : false; } catch { return false; }
};

const reads = new Map(); // path → { ref, shas: Set }
for (const line of existsSync(a.log) ? readFileSync(a.log, 'utf8').split('\n') : []) {
  const [path, ref, sha] = line.split('\t');
  if (!sha) continue;
  const e = reads.get(path) ?? { ref, shas: new Set() };
  e.shas.add(sha); reads.set(path, e);
}
const oldLine = reachable(['main', 'glacier']);
if (!oldLine.ok) { warnUnreachable('input-check', oldLine.why); say('nothing recorded'); process.exit(0); }
const heads = oldLine.shas;
const shaOf = (ref) => (/^[0-9a-f]{40}$/.test(ref) ? ref : heads[ref === 'glacier' ? 'glacier' : 'main']);
const differ = [], differMutable = [], oldMissing = [];
let equal = 0;
const { errors } = await r2.parallel([...reads.entries()], 8, async ([path, e]) => {
  let res;
  for (let i = 1; i <= 3; i++) {
    try { res = await fetch(rawUrl(shaOf(e.ref), path), { signal: AbortSignal.timeout(30_000) }); if (res.ok || res.status === 404) break; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 1000 * i));
  }
  if (!res || (!res.ok && res.status !== 404)) throw new Error('old line unreadable');
  if (res.status === 404) { oldMissing.push(path); return; }
  const sha = createHash('sha256').update(Buffer.from(await res.arrayBuffer())).digest('hex');
  if (e.shas.has(sha) && e.shas.size === 1) { equal++; return; }
  (pathUnique(path) ? differ : differMutable).push(path);
});
for (const e of errors) differMutable.push(`${e.item[0]} (old line unreadable)`);
// Cube inputs (--cube, --old-tree, --cube-prefixes): the tree the producer read (R2, bin/inputs.mjs) against the old line's
// tree noted at the start of the same job (--snapshot) — the same moment the old line's run read its own.
// Grouped by directory (point/<run>/t1, obs/v1, …): a group whose files differ, or exist on one side only, differs.
const cubeDiffer = [], cubeOneSided = [], cubeWeak = [];
let cubeFiles = 0;
if (a.cube && a['old-tree'] && existsSync(a['old-tree'])) {
  const { walk, hashFile } = await import('../lib/manifest.mjs');
  const mine = walk(a.cube, prefixes), theirs = JSON.parse(readFileSync(a['old-tree'], 'utf8')).files;
  const groups = {};
  // point/<run>/<tier>, point/stations-s/<run>, ruc/v1/<run>, obs/v1 …: the run directory (plus the tier of a point run)
  const group = (p) => {
    const s = p.split('/'), i = s.findIndex((x) => /^\d{10}$/.test(x));
    if (i < 0) return s.slice(0, 2).join('/');
    return s.slice(0, i + (s[0] === 'point' && i === 1 && s.length > 3 ? 2 : 1)).join('/');
  };
  // proof = path-unique binary data (cube chunks, field PNGs) with other bytes; JSON documents carry clock fields of their
  // own line (ageH, publishedAt) and only name a likely difference
  const strong = (p) => pathUnique(p) && !/\.json(\.gz)?$/.test(p);
  for (const p of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    cubeFiles++;
    const g = (groups[group(p)] ??= { n: 0, differ: 0, strong: 0, mine: 0, theirs: 0 });
    g.n++; if (mine[p]) g.mine++; if (theirs[p]) g.theirs++;
    if (mine[p] && theirs[p] && hashFile(mine[p]).gitSha === theirs[p]) continue;
    g.differ++;
    if (mine[p] && theirs[p] && strong(p)) g.strong++;
  }
  // a directory only one line holds (a run the other pruned or has not built yet) is reported, never an explanation
  for (const [g, x] of Object.entries(groups).sort()) {
    if (!x.differ) continue;
    if (!(x.mine && x.theirs)) cubeOneSided.push(`${g} (${x.differ}/${x.n} files)`);
    else if (x.strong) cubeDiffer.push(`${g} (${x.strong}/${x.n} data files)`);
    else cubeWeak.push(`${g} (cube, ${x.differ}/${x.n} documents)`);
  }
}
differ.push(...cubeDiffer);
differMutable.push(...cubeWeak);
const entry = { at: new Date().toISOString(), oldLine: heads, inputs: reads.size, cubeFiles, equal, differ: differ.sort(), differMutable: differMutable.sort(), oldMissing: oldMissing.sort(), cubeOneSided };
say(`run ${a.run}: ${reads.size} cross-reads from R2 · ${equal} equal to the old line · ${differ.length - cubeDiffer.length} path-unique differ · ${differMutable.length} fixed-path differ now · ${oldMissing.length} not in the old line · cube ${cubeFiles} files, ${cubeDiffer.length} groups differ`);
for (const p of [...differ, ...differMutable].slice(0, 8)) say(`  differs: ${p}`);
if (a['key-prefix']) { say('dry run — ledger not written'); process.exit(0); }
try {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { doc, etag } = await loadLedger(a.ledger);
    doc.runs[a.run] = entry;
    prune(doc, 120 * 3.6e6);
    try { await saveLedger(doc, { etag }); say(`ledger ${a.ledger}: run ${a.run} recorded`); break; } catch (e) { if (e.status !== 412 || attempt === 3) throw e; }
  }
} catch (e) { say(`ledger not written: ${e.message}`); }
