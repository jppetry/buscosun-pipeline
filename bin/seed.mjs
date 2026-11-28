#!/usr/bin/env node
// Seed stage 1 (design §8): everything no cron rebuilds (inventory §3) plus the whole branch
// `glacier`, from anonymous depth-1 fetches of buscosun-data at the SHAs fixed in products/seed.json.
// Then HEAD + size check of every seeded key, and `_status/seed.json`.
//   seed [--work <dir>] [--key-prefix _dry/] [--verify-only]
import { cpSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';
import { loadProduct, policyFor, MUTABLE } from '../lib/cachePolicy.mjs';
import { checkout } from '../lib/oldline.mjs';
import { publish } from './publish.mjs';

const log = (m) => console.log(`[seed] ${m}`);
const { values: a } = parseArgs({ options: { work: { type: 'string' }, 'key-prefix': { type: 'string', default: '' }, 'verify-only': { type: 'boolean', default: false } } });
const kp = a['key-prefix'];
const product = loadProduct('seed');
const policy = policyFor(product);
const t0 = Date.now();

let res = null;
if (!a['verify-only']) {
  const work = a.work ?? mkdtempSync(join(tmpdir(), 'seed-'));
  const glacierPrefixes = product.branches.glacier;
  const mainPaths = product.prefixes.filter((p) => !glacierPrefixes.includes(p));
  log(`fetch main @${product.source.main.slice(0, 8)} (${mainPaths.length} patterns) and glacier @${product.source.glacier.slice(0, 8)}`);
  checkout({ dir: join(work, 'main'), sha: product.source.main, paths: mainPaths });
  checkout({ dir: join(work, 'glacier'), sha: product.source.glacier, paths: glacierPrefixes });
  for (const p of glacierPrefixes) cpSync(join(work, 'glacier', p), join(work, 'main', p), { recursive: true });
  res = await publish({ product: 'seed', dir: join(work, 'main'), keyPrefix: kp, bootstrap: true, run: product.source.main, inputs: { source: product.source } });
}

const m = await manifest.load('seed', kp);
if (!m) throw new Error('no seed manifest');
const keys = Object.keys(m.files).sort();
log(`verify ${keys.length} keys (HEAD + size + headers)`);
const bad = [];
const { errors } = await r2.parallel(keys, 32, async (p) => {
  const h = await r2.head(kp + p);
  const want = policy(p);
  if (!h) return bad.push({ path: p, problem: 'missing' });
  if (h.size !== m.files[p][1]) bad.push({ path: p, problem: `size ${h.size} != ${m.files[p][1]}` });
  if (h.contentType !== want.contentType) bad.push({ path: p, problem: `content-type ${h.contentType}` });
  if (h.cacheControl !== want.cacheControl) bad.push({ path: p, problem: `cache-control ${h.cacheControl}` });
});
for (const e of errors) bad.push({ path: e.item, problem: e.error.message });
const bytes = keys.reduce((s, p) => s + m.files[p][1], 0);
const status = {
  schema: 1, product: 'seed', checkedAt: new Date().toISOString(), source: product.source,
  files: keys.length, bytes, ok: bad.length === 0, problems: bad.slice(0, 50),
  immutable: keys.filter((p) => policy(p).cacheControl !== MUTABLE).length,
  uploaded: res?.changed ?? null, durationS: Math.round((Date.now() - t0) / 1000),
  classA: r2.stats.classA + 1, classB: r2.stats.classB,
};
await r2.put(`${kp}_status/seed.json`, JSON.stringify(status, null, 1) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
log(`${keys.length} files, ${(bytes / 1e6).toFixed(2)} MB, ${bad.length} problems · Class A ${r2.stats.classA}, Class B ${r2.stats.classB}`);
for (const b of bad.slice(0, 10)) log(`  ${b.path}: ${b.problem}`);
if (bad.length) process.exit(1);
