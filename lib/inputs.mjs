// Cross-product inputs of a producer (E-R2-4), only from R2: each prefix is materialised from the manifest of the product
// that owns it plus the hand-built catalogues below it (product `static`), sha-checked; local files neither lists go.
// Used by bin/inputs.mjs (start of a job) and bin/r2-publish-cmd.mjs (radar refreshes its inputs during the long run).
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as manifest from './manifest.mjs';
import { globRe } from './cachePolicy.mjs';
import { materializeManifest } from './materialize.mjs';

const P = join(fileURLToPath(new URL('..', import.meta.url)), 'products');
export const covers = (pre, x) => (pre.endsWith('/') ? x.startsWith(pre) : x === pre);
export const loadLive = () => JSON.parse(readFileSync(join(P, 'live.json'), 'utf8')).onR2;
export const loadProducts = () => readdirSync(P).filter((f) => f.endsWith('.json') && f !== 'live.json').map((f) => JSON.parse(readFileSync(join(P, f), 'utf8')));

/** Owner of an input prefix. Throws when R2 does not serve it: there is no other source. */
export function ownerOf(pre, { products = loadProducts(), live = loadLive() } = {}) {
  if (!live.some((l) => covers(l, pre))) throw new Error(`${pre}: not in products/live.json — R2 does not serve it`);
  const owner = products.find((p) => p.name !== 'static' && (p.prefixes ?? []).some((x) => covers(x, pre)));
  if (!owner) throw new Error(`${pre}: no product owns it`);
  return owner;
}

/**
 * Bring `dir` to the R2 state of `prefixes`. → { owners: {prefix: product}, updated, files, staticFiles, reused, fetched,
 * pruned, unchanged, stamps: {product: manifest time} }. `known` = `updated` of the previous call: with the same manifests nothing is read or hashed again.
 * Each manifest is read once, so all prefixes of one product are from the same moment. Order over all prefixes: data,
 * then pointers, then deletes — a reader in between never sees a pointer to a missing file.
 */
export async function syncInputs(prefixes, dir, { known = null, load = manifest.load, materialize = materializeManifest, products = loadProducts(), live = loadLive() } = {}) {
  const groups = new Map(); // owner name → { owner, pres }
  const owners = {};
  for (const pre of prefixes) {
    const owner = ownerOf(pre, { products, live });
    owners[pre] = owner.name;
    const g = groups.get(owner.name) ?? { owner, pres: [] };
    g.pres.push(pre); groups.set(owner.name, g);
  }
  const st = await load('static');
  if (!st) throw new Error('no manifest for static on R2');
  for (const g of groups.values()) {
    g.m = await load(g.owner.name);
    if (!g.m) throw new Error(`${g.pres.join(', ')}: no manifest for ${g.owner.name} on R2`);
  }
  const updated = [st, ...[...groups.values()].map((g) => g.m)].map((m) => `${m.product}@${m.updated}`).join('|');
  if (known === updated) return { owners, updated, unchanged: true };
  const stamps = Object.fromEntries([...groups.values()].map((g) => [g.owner.name, g.m.updated]));
  const out = { owners, stamps, updated, files: 0, staticFiles: 0, reused: 0, fetched: 0, pruned: 0, unchanged: false };
  const take = async (m, pick, what) => {
    const r = await materialize(m, dir, { filter: pick });
    if (r.errors.length) throw new Error(`${what}: ${r.errors.length} of ${r.files} files unreadable (${r.errors[0].item}: ${r.errors[0].error.message})`);
    out.files += r.files; out.reused += r.reused; out.fetched += r.fetched;
    return r.files;
  };
  const parts = [...groups.values()].map((g) => {
    const res = (g.owner.pointers ?? []).map(globRe);
    return { ...g, isPointer: (p) => res.some((re) => re.test(p)), inPre: (p) => g.pres.some((pre) => covers(pre, p)) };
  });
  for (const g of parts) {
    for (const pre of g.pres) if (![g.m, st].some((m) => Object.keys(m.files).some((p) => covers(pre, p)))) throw new Error(`${pre}: R2 lists no file`);
    out.staticFiles += await take(st, (p) => g.inPre(p) && !g.m.files[p], g.owner.name);
    await take(g.m, (p) => g.inPre(p) && !g.isPointer(p), g.owner.name);
  }
  for (const g of parts) await take(g.m, (p) => g.inPre(p) && g.isPointer(p), g.owner.name);
  for (const g of parts) for (const rel of Object.keys(manifest.walk(dir, g.pres))) if (!g.m.files[rel] && !st.files[rel]) { rmSync(join(dir, rel), { force: true }); out.pruned++; }
  return out;
}
