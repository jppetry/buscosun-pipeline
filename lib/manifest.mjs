// Per-product manifest in the bucket: `<keyPrefix>_pipeline/manifest/<product>.json`.
// { schema, product, run, updated, bootstrap?, files: { path: [sha256, size] }, pendingDelete: [path], inputs?, stats? }
// Read via S3 GetObject only (never the CDN), so it is always current.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { createHash } from 'node:crypto';
import * as r2 from './r2.mjs';

export const manifestKey = (product, keyPrefix = '') => `${keyPrefix}_pipeline/manifest/${product}.json`;

/** Copy of the manifest a dry run started from (bin/bootstrap.mjs writes it, bin/dry-snapshot.mjs reads it). */
export const baseKey = (product, keyPrefix = '') => `${keyPrefix}_pipeline/manifest/${product}.base.json`;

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
  return { buf, sha: createHash('sha256').update(buf).digest('hex'), size: buf.length, gitSha: gitBlobSha(buf) };
}

/** Git blob sha1 of a buffer — lets `compare` check R2 bytes against the old line's tree without downloading either. */
export const gitBlobSha = (buf) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

/** pendingDelete entries: `[path, sinceIso]` (legacy: bare path = since epoch). */
const pend = (e) => (Array.isArray(e) ? { p: e[0], since: Date.parse(e[1]) || 0 } : { p: e, since: 0 });

/**
 * Diff a new file map `{ path: [sha, size, semSha?] }` against the previous manifest.
 *   changed  new paths, or another sha — for files with a semantic hash (volatile keys removed) the semantic hash decides
 *   kept     unchanged only by their semantic hash: R2 keeps the previous bytes, the manifest keeps the previous entry
 *   due      pending deletes whose slack (`slackMs`, default 0 = one run) has passed and that are still absent
 *   pending  the new pendingDelete: still-waiting old entries + paths gone in this run (since = now)
 */
export function diff(prev, next, { slackMs = 0, now = Date.now() } = {}) {
  const pf = prev?.files ?? {};
  const changed = [], kept = [];
  for (const [p, e] of Object.entries(next)) {
    const o = pf[p];
    if (!o) { changed.push(p); continue; }
    if (e[2] && o[2]) { if (e[2] !== o[2]) changed.push(p); else if (e[0] !== o[0]) kept.push(p); continue; }
    if (e[0] !== o[0]) changed.push(p);
  }
  const due = [], pending = [];
  for (const { p, since } of (prev?.pendingDelete ?? []).map(pend)) {
    if (next[p]) continue;                                   // came back
    if (now - since >= slackMs && (slackMs > 0 || since < now)) due.push(p); else pending.push([p, new Date(since).toISOString()]);
  }
  const stamp = new Date(now).toISOString();
  for (const p of Object.keys(pf)) if (!next[p]) pending.push([p, stamp]);
  return { changed, kept, due, pending, gone: Object.keys(pf).filter((p) => !next[p]) };
}
