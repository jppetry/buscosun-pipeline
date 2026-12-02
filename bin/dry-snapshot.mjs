#!/usr/bin/env node
// dry-snapshot --products a,b --key-prefix _dry/… --out <dir>
// What a dry run wrote, before bin/drop.mjs deletes it: per product `<p>.json` = { base, files } (manifest the run started
// from and manifest it left) and the bytes of every file it changed. The artifact of two dry runs (normal and cut off from
// the old line) goes into bin/dry-diff.mjs. Never fails a job for a product the run did not publish.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';
import { materializeManifest } from '../lib/materialize.mjs';

const { values: a } = parseArgs({ options: { products: { type: 'string' }, 'key-prefix': { type: 'string' }, out: { type: 'string' } } });
const kp = a['key-prefix'];
if (!a.products || !a.out || !/^_(dry|test)\//.test(kp ?? '')) { console.error('usage: dry-snapshot --products a,b --key-prefix _dry/ --out <dir>'); process.exit(2); }
mkdirSync(a.out, { recursive: true });
for (const p of a.products.split(',').filter(Boolean)) {
  const m = await manifest.load(p, kp);
  if (!m) { console.log(`[dry-snapshot] ${p}: no manifest under ${kp}`); continue; }
  const b = await r2.get(manifest.baseKey(p, kp));
  const base = b ? JSON.parse(b.body.toString('utf8')).files : {};
  const changed = Object.keys(m.files).filter((f) => base[f]?.[0] !== m.files[f][0]);
  const r = await materializeManifest(m, join(a.out, 'files'), { keyPrefix: kp, filter: (f) => base[f]?.[0] !== m.files[f][0] });
  writeFileSync(join(a.out, `${p}.json`), JSON.stringify({ product: p, updated: m.updated, inputs: m.inputs ?? null, base, files: m.files }));
  console.log(`[dry-snapshot] ${p}: ${Object.keys(m.files).length} files, ${changed.length} changed by the run, ${Object.keys(base).filter((f) => !m.files[f]).length} gone${r.errors.length ? `, ${r.errors.length} unreadable` : ''}`);
}
