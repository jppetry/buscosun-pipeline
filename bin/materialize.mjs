#!/usr/bin/env node
// Materialise a product's tree from R2 (per manifest, S3 GetObject = Class B) into --dir, sha-checked.
// The producer then runs on it as if it were the old line's checkout (design §5).
//   materialize --product <p> --dir <dir> [--key-prefix _dry/] [--only <path prefix>]
import { parseArgs } from 'node:util';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';
import { materializeManifest } from '../lib/materialize.mjs';

const { values: a } = parseArgs({ options: { product: { type: 'string' }, dir: { type: 'string' }, 'key-prefix': { type: 'string', default: '' }, only: { type: 'string' } } });
if (!a.product || !a.dir) { console.error('usage: materialize --product <p> --dir <dir> [--key-prefix _dry/] [--only <prefix>]'); process.exit(2); }
const kp = a['key-prefix'];
const m = await manifest.load(a.product, kp);
if (!m) { console.error(`[materialize] no manifest for ${a.product} — bootstrap first`); process.exit(1); }
const r = await materializeManifest(m, a.dir, { keyPrefix: kp, filter: a.only ? (p) => p.startsWith(a.only) : undefined });
for (const e of r.errors) console.error(`[materialize] ${e.item}: ${e.error.message}`);
console.log(`[materialize] ${a.product}${a.only ? ` (${a.only})` : ''}: ${r.files} files (${r.reused} already local) · Class B ${r2.stats.classB}`);
if (r.errors.length) process.exit(1);
