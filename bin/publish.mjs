#!/usr/bin/env node
// publish --product <p> --dir <tree> [--key-prefix _dry/] [--bootstrap] [--run <id>] [--inputs <json>] [--force] [--state-file <f>]
//
// Uploads the product's files under `--dir` (laid out like the buscosun-data checkout) to R2:
//   1. previous manifest (local --state-file if present, else S3 GET; missing → abort, unless --bootstrap)
//   2. hash the tree; only new/changed files are uploaded (hash skip). Files listed under `volatile` in
//      products/<p>.json are compared without their volatile keys (e.g. `updatedAt`): a change of those
//      keys alone is not uploaded (docs/deviations.md)
//   3. data files (parallel 16, 4 attempts each); any failure → no pointer is written, exit 1
//   4. pointers in configured order, sequentially
//   5. deletes of earlier runs whose slack has passed (`slackSec`, default: one run); failures carry over
//   6. new manifest
// Logs counts and paths only.
import { resolve } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';
import { globRe, loadProduct, policyFor, IMMUTABLE } from '../lib/cachePolicy.mjs';
import { oldLineOff, violations } from '../lib/oldline.mjs';

const log = (m) => console.log(`[publish] ${m}`);

/** sha256 of a JSON document without the given top-level keys; null if it does not parse. */
function semanticSha(buf, keys) {
  try {
    const doc = JSON.parse(buf.toString('utf8'));
    for (const k of keys) delete doc[k];
    return createHash('sha256').update(JSON.stringify(doc)).digest('hex');
  } catch { return null; }
}

export async function publish({ product: name, dir, keyPrefix = '', bootstrap = false, run, inputs, force = false, stateFile, quiet = false }) {
  const say = quiet ? () => {} : log;
  const product = loadProduct(name);
  // OLD_LINE=0: a producer that asked the old line anyway has incomplete data, whatever it made of the error.
  const bad = oldLineOff() ? violations() : [];
  if (bad.length) throw new Error(`OLD_LINE=0, but this job asked the old line for ${bad.length} path(s) — nothing is published: ${bad.slice(0, 5).join(', ')}`);
  const policy = policyFor(product);
  const pointerRes = (product.pointers ?? []).map(globRe);
  const pointerRank = (p) => pointerRes.findIndex((r) => r.test(p));
  const volatile = Object.entries(product.volatile ?? {}).map(([g, keys]) => [globRe(g), keys]);
  const volatileKeys = (p) => volatile.find(([re]) => re.test(p))?.[1];

  let prev = null;
  if (stateFile && existsSync(stateFile) && !bootstrap) { try { prev = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { prev = null; } }
  if (!prev) prev = await manifest.load(name, keyPrefix);
  if (!prev && !bootstrap) throw new Error(`no manifest for ${name} under '${keyPrefix || '/'}' — run the bootstrap first`);
  if (prev && bootstrap) say(`manifest exists — bootstrap overwrites it`);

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
    const vk = volatileKeys(p);
    const sem = vk ? semanticSha(h.buf, vk) : null;
    // [sha256, size, semantic sha | null, git blob sha1]; the git sha lets compare check against the old line's tree.
    files[p] = [h.sha, h.size, sem ?? null, h.gitSha];
    bufs[p] = h.buf;
  }
  const base = force ? null : prev;
  const { changed: changedRaw, kept: keptRaw, due, pending } = manifest.diff(base, files, { slackMs: (product.slackSec ?? 0) * 1000 });
  // `volatileAlone`: skip a volatile-only change only when nothing else changed — the old publisher's rule for products
  // that drop a status-only commit but commit the fresh status together with real changes (sea-publish.mjs).
  const kept = product.volatileAlone && changedRaw.length ? [] : keptRaw;
  if (kept !== keptRaw) changedRaw.push(...keptRaw);
  // A volatile-only change keeps the previous entry: R2 still holds the previous bytes.
  for (const p of kept) files[p] = prev.files[p];
  const changed = changedRaw.sort();
  const immutableRewritten = changed.filter((p) => prev?.files[p] && policy(p).cacheControl === IMMUTABLE);
  for (const p of immutableRewritten.slice(0, 5)) say(`WARNING immutable path rewritten with other bytes: ${p}`);
  const data = changed.filter((p) => pointerRank(p) < 0);
  const pointers = changed.filter((p) => pointerRank(p) >= 0).sort((a, b) => pointerRank(a) - pointerRank(b) || a.localeCompare(b));
  const deleteNow = (force ? (prev?.pendingDelete ?? []).map((e) => (Array.isArray(e) ? e[0] : e)) : due).filter((p) => !files[p]);
  say(`${name}: ${Object.keys(files).length} files, ${data.length} data + ${pointers.length} pointers changed, ${Object.keys(files).length - changed.length} unchanged (${kept.length} timestamp-only), ${deleteNow.length} to delete, ${pending.length} pending`);

  const samePending = JSON.stringify(pending) === JSON.stringify(prev?.pendingDelete ?? []);
  if (!changed.length && !deleteNow.length && samePending && prev && !bootstrap) {
    say('nothing changed — no PUT, manifest untouched');
    return { changed: 0, kept: kept.length, deleted: 0, immutableRewritten: 0, stats: { ...r2.stats } };
  }

  const up = async (p) => r2.put(keyPrefix + p, bufs[p], policy(p));
  const { errors } = await r2.parallel(data, 16, up);
  if (errors.length) {
    for (const e of errors.slice(0, 10)) log(`upload failed: ${e.item} — ${e.error.message}`);
    throw new Error(`${errors.length} data uploads failed — no pointer written`);
  }
  for (const p of pointers) await up(p);

  const { errors: delErr } = await r2.parallel(deleteNow, 16, (p) => r2.del(keyPrefix + p));
  const stamp = new Date().toISOString();
  const next = {
    schema: 1, product: name, run: run ?? prev?.run ?? null, updated: stamp,
    ...(bootstrap ? { bootstrap: true } : {}),
    ...(inputs ? { inputs } : prev?.inputs ? { inputs: prev.inputs } : {}),
    files,
    pendingDelete: [...pending, ...delErr.map((e) => [e.item, stamp])].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    stats: { classA: r2.stats.classA + 1, classB: r2.stats.classB, uploaded: changed.length, bytesUp: r2.stats.bytesUp },
  };
  await manifest.save(next, keyPrefix);
  if (stateFile) writeFileSync(stateFile, JSON.stringify(next));
  say(`${pointers.length ? `${pointers.length} pointers (${pointers.slice(-3).join(', ')}) · ` : ''}manifest written · deleted ${deleteNow.length - delErr.length}${delErr.length ? `, ${delErr.length} carried over` : ''} · Class A ${r2.stats.classA}, Class B ${r2.stats.classB}, up ${(r2.stats.bytesUp / 1024).toFixed(1)} KB`);
  return { changed: changed.length, kept: kept.length, deleted: deleteNow.length - delErr.length, immutableRewritten: immutableRewritten.length, stats: { ...r2.stats } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values: a } = parseArgs({ options: { product: { type: 'string' }, dir: { type: 'string' }, 'key-prefix': { type: 'string', default: '' }, bootstrap: { type: 'boolean', default: false }, run: { type: 'string' }, inputs: { type: 'string' }, force: { type: 'boolean', default: false }, 'state-file': { type: 'string' } } });
  if (!a.product || !a.dir) { console.error('usage: publish --product <p> --dir <tree> [--key-prefix _dry/] [--bootstrap] [--run id] [--inputs json] [--force] [--state-file f]'); process.exit(2); }
  publish({ product: a.product, dir: a.dir, keyPrefix: a['key-prefix'], bootstrap: a.bootstrap, run: a.run, inputs: a.inputs ? JSON.parse(a.inputs) : undefined, force: a.force, stateFile: a['state-file'] })
    .catch((e) => { console.error(`[publish] FAILED: ${e.message}`); process.exit(1); });
}
