#!/usr/bin/env node
// health — daily check of the R2 line on its own (health.yml), without the old line: is the newest data of every product
// fresh (rules in lib/health.mjs), and does every file of every manifest exist with the right size, Content-Type and
// Cache-Control? Writes _status/health.json; red (exit 1) with one annotation per finding.
//
//   node --env-file=.env bin/health.mjs [--no-status] [--age-only]
//
// R2: 1 GET per manifest and pointer, 1 HEAD per file (≈ 21 000, Class B), 1 PUT. No ListObjects, nothing is deleted.
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as r2 from '../lib/r2.mjs';
import { load } from '../lib/manifest.mjs';
import { policyFor, loadProduct, MUTABLE } from '../lib/cachePolicy.mjs';
import { judgeAge, FIELD_RULES } from '../lib/health.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const has = (n) => process.argv.includes(`--${n}`);
const products = readdirSync(join(ROOT, 'products')).filter((f) => f.endsWith('.json') && f !== 'live.json').map((f) => f.slice(0, -5));

const manifests = Object.fromEntries(await Promise.all(products.map(async (p) => [p, await load(p).catch(() => null)])));
const docs = Object.fromEntries(await Promise.all(FIELD_RULES.filter((r) => r.fields).map(async (r) => {
  const o = await r2.get(r.path).catch(() => null);
  try { return [r.path, JSON.parse(o.body)]; } catch { return [r.path, null]; }
})));
const age = judgeAge({ now: Date.now(), manifests, docs });

/** What is wrong with these paths of a product now: [[path, why], …]. */
async function broken(product, manifest, paths) {
  const pol = policyFor(loadProduct(product)), bad = [];
  await r2.parallel(paths, 24, async (path) => {
    const h = await r2.head(path).catch((e) => ({ error: String(e.message) })), want = pol(path);
    const why = !h ? 'missing' : h.error ? `head error: ${h.error}`
      : h.size !== manifest.files[path][1] ? `size ${h.size}, manifest ${manifest.files[path][1]}`
      : h.contentType !== want.contentType ? `content-type ${h.contentType}`
      : h.cacheControl !== want.cacheControl ? `cache-control ${h.cacheControl}` : null;
    if (why) bad.push([path, why]);
  });
  return bad;
}

const files = {}, fileRed = [];
if (!has('age-only')) {
  for (const p of products) {
    let m = manifests[p];
    if (!m) { fileRed.push(`${p}: no readable manifest`); continue; }
    files[p] = Object.keys(m.files).length;
    let bad = await broken(p, m, Object.keys(m.files));
    // A producer may publish while this runs: what is still wrong against a fresh manifest, three times, is wrong.
    for (let i = 0; bad.length && i < 3; i++) {
      await new Promise((r) => setTimeout(r, 10_000));
      m = (await load(p).catch(() => null)) ?? m;
      bad = await broken(p, m, bad.map(([path]) => path).filter((path) => m.files[path]));
    }
    if (bad.length) fileRed.push(`${p}: ${bad.length} file(s), e.g. ${bad.slice(0, 3).map(([path, why]) => `${path} (${why})`).join(', ')}`);
  }
}

const red = [...age.red, ...fileRed];
const report = { schema: 1, kind: 'health', checkedAt: new Date().toISOString(), ok: !red.length, red, age: age.rows, files, job: process.env.GITHUB_RUN_ID ?? 'local' };
if (!has('no-status')) await r2.put('_status/health.json', JSON.stringify(report, null, 1) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
for (const x of age.rows) console.log(`${x.ok ? 'ok ' : 'RED'} ${x.what} · ${x.newest ?? 'no data time'} · ${x.ageH ?? '?'} h (limit ${x.maxH} h)`);
for (const x of red) console.log(`::error title=health::${x}`);
console.log(`[health] ${red.length ? `${red.length} finding(s)` : 'ok'} · ${age.rows.length} data times · ${Object.values(files).reduce((a, n) => a + n, 0)} files · Class A ${r2.stats.classA}, Class B ${r2.stats.classB}`);
if (red.length) process.exitCode = 1;
