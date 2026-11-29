#!/usr/bin/env node
// Integrity of what R2 holds, independent of the old line: every manifest entry is HEADed (exists, size, Content-Type,
// Cache-Control per products/<p>.json); with --sample=N, N random objects plus every mutable JSON are downloaded and
// their sha256 checked against the manifest and parsed. Paths owned by two manifests are listed. No ListObjects.
//
//   node --env-file=.env bin/integrity.mjs [--products a,b] [--sample=300] [--out report.json]
import { readdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import * as r2 from '../lib/r2.mjs';
import { load } from '../lib/manifest.mjs';
import { policyFor, loadProduct, MUTABLE } from '../lib/cachePolicy.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const all = readdirSync(join(ROOT, 'products')).filter((f) => f.endsWith('.json') && f !== 'live.json').map((f) => f.slice(0, -5));
const products = arg('products') ? arg('products').split(',') : all;
const sampleN = Number(arg('sample', 0));

const owner = new Map();
const problems = [];
const counts = {};
let headed = 0;
for (const p of products) {
  const m = await load(p).catch(() => null);
  if (!m) { counts[p] = 'no manifest'; continue; }
  const pol = policyFor(loadProduct(p));
  const entries = Object.entries(m.files);
  counts[p] = { files: entries.length, bad: 0 };
  for (const [path] of entries) {
    if (owner.has(path)) problems.push({ product: p, path, kind: 'two owners', detail: owner.get(path) });
    else owner.set(path, p);
  }
  await r2.parallel(entries, 24, async ([path, e]) => {
    const h = await r2.head(path).catch((err) => ({ error: String(err.message) }));
    headed++;
    const want = pol(path);
    const bad = (kind, detail) => { counts[p].bad++; problems.push({ product: p, path, kind, detail }); };
    if (!h) return bad('missing', 'in manifest, not on R2');
    if (h.error) return bad('head error', h.error);
    if (h.size !== e[1]) bad('size', `${h.size} ≠ manifest ${e[1]}`);
    if (h.contentType !== want.contentType) bad('content-type', `${h.contentType} ≠ ${want.contentType}`);
    if (h.cacheControl !== want.cacheControl) bad('cache-control', `${h.cacheControl} ≠ ${want.cacheControl}`);
  });
  process.stderr.write(`${p}: ${entries.length} headed, ${counts[p].bad} bad\n`);
}

// Content: every mutable JSON (pointers, indexes, status) and a random sample of the rest.
const pick = [...owner.entries()].filter(([path, p]) => path.endsWith('.json') && policyFor(loadProduct(p))(path).cacheControl === MUTABLE);
const rest = [...owner.entries()].filter((x) => !pick.includes(x));
for (let i = 0; i < sampleN && rest.length; i++) pick.push(rest.splice(Math.floor(Math.random() * rest.length), 1)[0]);
const mans = Object.fromEntries(await Promise.all([...new Set(pick.map(([, p]) => p))].map(async (p) => [p, await load(p)])));
let fetched = 0;
await r2.parallel(pick, 16, async ([path, p]) => {
  const buf = await r2.get(path).catch(() => null);
  fetched++;
  if (!buf) return problems.push({ product: p, path, kind: 'get failed' });
  const e = mans[p].files[path];
  if (r2.sha256(buf) !== e[0]) problems.push({ product: p, path, kind: 'sha256', detail: 'bytes differ from manifest' });
  if (/\.json(\.gz)?$/.test(path) || /\.jsonl$/.test(path)) {
    try {
      const text = (path.endsWith('.gz') ? gunzipSync(buf) : buf).toString('utf8');
      if (path.endsWith('.jsonl')) text.split('\n').filter(Boolean).forEach((l) => JSON.parse(l)); else JSON.parse(text);
    } catch (err) { problems.push({ product: p, path, kind: 'json', detail: String(err.message).slice(0, 120) }); }
  }
});

const report = { at: new Date().toISOString(), headed, fetched, counts, problems, r2: r2.stats };
if (arg('out')) writeFileSync(arg('out'), JSON.stringify(report, null, 1));
console.log(JSON.stringify({ headed, fetched, problems: problems.length, byKind: problems.reduce((a, x) => ((a[x.kind] = (a[x.kind] ?? 0) + 1), a), {}) }));
for (const x of problems.slice(0, 40)) console.log(`${x.kind}  ${x.product}  ${x.path}  ${x.detail ?? ''}`);
