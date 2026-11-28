#!/usr/bin/env node
// Materialise a product's tree from R2 (per manifest, S3 GetObject = Class B) into --dir, sha-checked.
// The producer then runs on it as if it were the old line's checkout (design §5).
//   materialize --product <p> --dir <dir> [--key-prefix _dry/] [--only <path prefix>] [--prune] [--skip-owned]
// --prune: delete local files under --only (or the whole dir) that the manifest does not list (cached trees).
import { parseArgs } from 'node:util';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';
import { materializeManifest } from '../lib/materialize.mjs';
import { loadProduct } from '../lib/cachePolicy.mjs';

const { values: a } = parseArgs({ options: { product: { type: 'string' }, dir: { type: 'string' }, 'key-prefix': { type: 'string', default: '' }, only: { type: 'string' }, prune: { type: 'boolean', default: false }, 'skip-owned': { type: 'boolean', default: false } } });
if (!a.product || !a.dir) { console.error('usage: materialize --product <p> --dir <dir> [--key-prefix _dry/] [--only <prefix>]'); process.exit(2); }
const kp = a['key-prefix'];
const m = await manifest.load(a.product, kp);
if (!m) { console.error(`[materialize] no manifest for ${a.product} — bootstrap first`); process.exit(1); }
// --skip-owned: leave out paths the product hands to their owner (seed ownedBy: point/static/{hmodel,z0mod}) — the owner's manifest has them.
const owned = a['skip-owned'] ? Object.keys(loadProduct(a.product).ownedBy ?? {}) : [];
const r = await materializeManifest(m, a.dir, { keyPrefix: kp, filter: (p) => (!a.only || p.startsWith(a.only)) && !owned.some((o) => p.startsWith(o)), prune: a.prune ? [a.only ?? ''] : null });
for (const e of r.errors) console.error(`[materialize] ${e.item}: ${e.error.message}`);
console.log(`[materialize] ${a.product}${a.only ? ` (${a.only})` : ''}: ${r.files} files (${r.reused} already local${r.pruned ? `, ${r.pruned} stale removed` : ''}) · Class B ${r2.stats.classB}`);
if (r.errors.length) process.exit(1);
