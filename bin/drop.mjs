#!/usr/bin/env node
// Remove a scratch copy of a product (only under _dry/ or _test/): every key in its manifest, its
// pendingDelete, then the manifest itself. No listing.
//   drop --product <p> --key-prefix _dry/
import { parseArgs } from 'node:util';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';

const { values: a } = parseArgs({ options: { product: { type: 'string' }, 'key-prefix': { type: 'string' } } });
const kp = a['key-prefix'];
if (!a.product || !/^_(dry|test)\//.test(kp ?? '')) { console.error('usage: drop --product <p> --key-prefix _dry/|_test/ (scratch prefixes only)'); process.exit(2); }
const m = await manifest.load(a.product, kp);
if (!m) { console.log(`[drop] nothing under ${kp} for ${a.product}`); process.exit(0); }
const keys = [...new Set([...Object.keys(m.files), ...m.pendingDelete.map((e) => (Array.isArray(e) ? e[0] : e))])];
const { errors } = await r2.parallel(keys, 16, (p) => r2.del(kp + p));
if (errors.length) { console.error(`[drop] ${errors.length} deletes failed`); process.exit(1); }
await r2.del(manifest.baseKey(a.product, kp));
await r2.del(manifest.manifestKey(a.product, kp));
console.log(`[drop] ${a.product}: deleted ${keys.length} keys + manifest under ${kp}`);
