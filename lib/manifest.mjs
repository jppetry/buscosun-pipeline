// Per-product manifest in the bucket: `<keyPrefix>_pipeline/manifest/<product>.json`.
// { schema, product, run, updated, bootstrap?, files: { path: [sha256, size] }, pendingDelete: [path], inputs?, stats? }
// Read via S3 GetObject only (never the CDN), so it is always current.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { createHash } from 'node:crypto';
import * as r2 from './r2.mjs';

export const manifestKey = (product, keyPrefix = '') => `${keyPrefix}_pipeline/manifest/${product}.json`;

export async function load(product, keyPrefix = '') {
  const o = await r2.get(manifestKey(product, keyPrefix));
  if (!o) return null;
  const m = JSON.parse(o.body.toString('utf8'));
  if (m.schema !== 1 || m.product !== product || typeof m.files !== 'object') throw new Error(`manifest ${product}: unreadable`);
  m.pendingDelete ??= [];
  return m;
}

export async function save(m, keyPrefix = '') {
  const body = JSON.stringify(m, null, 0) + '\n';
  await r2.put(manifestKey(m.product, keyPrefix), body, { contentType: 'application/json', cacheControl: 'no-store' });
}

/** Walk `root`, return { 'rel/posix/path': absPath } for files under any of `prefixes` (dirs, with trailing '/', or exact files). */
export function walk(root, prefixes) {
  const out = {};
  const rec = (rel) => {
    const abs = join(root, rel);
    let st;
    try { st = statSync(abs); } catch { return; }
    if (st.isDirectory()) { for (const n of readdirSync(abs)) rec(rel ? posix.join(rel, n) : n); }
    else if (st.isFile()) out[rel] = abs;
  };
  for (const p of prefixes) rec(p.replace(/\/+$/, ''));
  return out;
}

export function hashFile(abs) {
  const buf = readFileSync(abs);
  return { buf, sha: createHash('sha256').update(buf).digest('hex'), size: buf.length };
}

/**
 * Diff a new file map against the previous manifest.
 * changed: paths new or with another sha. gone: paths in prev, not in next.
 * toDelete: prev.pendingDelete still absent now (one run of slack, design §4 step 6).
 */
export function diff(prev, next) {
  const pf = prev?.files ?? {};
  const changed = Object.keys(next).filter((p) => !pf[p] || pf[p][0] !== next[p][0]);
  const gone = Object.keys(pf).filter((p) => !next[p]);
  const toDelete = (prev?.pendingDelete ?? []).filter((p) => !next[p]);
  return { changed, gone, toDelete };
}
