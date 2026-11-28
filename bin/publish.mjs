#!/usr/bin/env node
// publish --product <p> --dir <tree> [--key-prefix _dry/] [--bootstrap] [--run <id>] [--inputs <json>] [--force]
//
// Uploads the product's files under `--dir` (laid out like the buscosun-data checkout) to R2:
//   1. load previous manifest (missing → abort, unless --bootstrap)
//   2. hash the tree; only new/changed files are uploaded (hash skip)
//   3. data files (parallel 16, 4 attempts each); any failure → no pointer is written, exit 1
//   4. pointers in configured order, sequentially
//   5. new manifest (files, pendingDelete = files gone in this run)
//   6. delete the PREVIOUS run's pendingDelete (one run of slack); failed deletes carry over
// Logs counts and paths only.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';
import { globRe, loadProduct, policyFor } from '../lib/cachePolicy.mjs';

const log = (m) => console.log(`[publish] ${m}`);

export async function publish({ product: name, dir, keyPrefix = '', bootstrap = false, run, inputs, force = false }) {
  const product = loadProduct(name);
  const policy = policyFor(product);
  const pointerRes = (product.pointers ?? []).map(globRe);
  const pointerRank = (p) => pointerRes.findIndex((r) => r.test(p));

  const prev = await manifest.load(name, keyPrefix);
  if (!prev && !bootstrap) throw new Error(`no manifest for ${name} under '${keyPrefix || '/'}' — run the bootstrap first`);
  if (prev && bootstrap) log(`manifest exists — bootstrap overwrites it`);

  const tree = manifest.walk(resolve(dir), product.prefixes);
  const outside = Object.keys(tree).filter((p) => !product.prefixes.some((x) => (x.endsWith('/') ? p.startsWith(x) : p === x)));
  if (outside.length) throw new Error(`paths outside the product: ${outside.slice(0, 3).join(', ')}`);
  for (const ex of product.exclude ?? []) { const re = globRe(ex); for (const p of Object.keys(tree)) if (re.test(p)) delete tree[p]; }
  if (!Object.keys(tree).length && !product.allowEmpty) throw new Error(`tree for ${name} is empty — refusing to publish (would delete everything)`);

  const files = {};
  const bufs = {};
  for (const [p, abs] of Object.entries(tree)) {
    const h = manifest.hashFile(abs);
    policy(p); // throws early on an unknown extension
    files[p] = [h.sha, h.size];
    bufs[p] = h.buf;
  }
  const { changed: changedRaw, gone, toDelete } = manifest.diff(force ? null : prev, files);
  const changed = changedRaw.sort();
  const data = changed.filter((p) => pointerRank(p) < 0);
  const pointers = changed.filter((p) => pointerRank(p) >= 0).sort((a, b) => pointerRank(a) - pointerRank(b) || a.localeCompare(b));
  const realGone = force ? Object.keys(prev?.files ?? {}).filter((p) => !files[p]) : gone;
  const deleteNow = (force ? prev?.pendingDelete ?? [] : toDelete).filter((p) => !files[p]);
  log(`${name}: ${Object.keys(files).length} files, ${data.length} data + ${pointers.length} pointers changed, ${Object.keys(files).length - changed.length} unchanged (skipped), ${realGone.length} gone, ${deleteNow.length} to delete`);

  if (!changed.length && !realGone.length && !deleteNow.length && prev && !bootstrap) {
    log('nothing changed — no PUT, manifest untouched');
    return { changed: 0, deleted: 0, stats: { ...r2.stats } };
  }

  const up = async (p) => r2.put(keyPrefix + p, bufs[p], policy(p));
  const { errors } = await r2.parallel(data, 16, up);
  if (errors.length) {
    for (const e of errors.slice(0, 10)) log(`upload failed: ${e.item} — ${e.error.message}`);
    throw new Error(`${errors.length} data uploads failed — no pointer written`);
  }
  for (const p of pointers) await up(p);
  for (const p of pointers) log(`pointer ${p}`);

  const next = {
    schema: 1, product: name, run: run ?? prev?.run ?? null, updated: new Date().toISOString(),
    ...(bootstrap ? { bootstrap: true } : {}),
    ...(inputs ? { inputs } : prev?.inputs ? { inputs: prev.inputs } : {}),
    files,
    pendingDelete: [...new Set(realGone)].sort(),
  };
  // Delete the previous run's leftovers AFTER the new manifest; anything that fails carries over.
  const { errors: delErr } = await r2.parallel(deleteNow, 16, (p) => r2.del(keyPrefix + p));
  for (const e of delErr) next.pendingDelete.push(e.item);
  next.pendingDelete = [...new Set(next.pendingDelete)].sort();
  next.stats = { classA: r2.stats.classA + 1, classB: r2.stats.classB, uploaded: changed.length, bytesUp: r2.stats.bytesUp };
  await manifest.save(next, keyPrefix);
  log(`manifest written · deleted ${deleteNow.length - delErr.length}${delErr.length ? `, ${delErr.length} deletes carried over` : ''} · Class A ${r2.stats.classA}, Class B ${r2.stats.classB}, up ${(r2.stats.bytesUp / 1024).toFixed(1)} KB`);
  return { changed: changed.length, deleted: deleteNow.length - delErr.length, stats: { ...r2.stats } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values: a } = parseArgs({ options: { product: { type: 'string' }, dir: { type: 'string' }, 'key-prefix': { type: 'string', default: '' }, bootstrap: { type: 'boolean', default: false }, run: { type: 'string' }, inputs: { type: 'string' }, force: { type: 'boolean', default: false } } });
  if (!a.product || !a.dir) { console.error('usage: publish --product <p> --dir <tree> [--key-prefix _dry/] [--bootstrap] [--run id] [--inputs json] [--force]'); process.exit(2); }
  publish({ product: a.product, dir: a.dir, keyPrefix: a['key-prefix'], bootstrap: a.bootstrap, run: a.run, inputs: a.inputs ? JSON.parse(a.inputs) : undefined, force: a.force })
    .catch((e) => { console.error(`[publish] FAILED: ${e.message}`); process.exit(1); });
}
