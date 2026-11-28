#!/usr/bin/env node
// Materialise a product's tree from R2 (per manifest, S3 GetObject = Class B) into --dir, sha-checked.
// The producer then runs on it as if it were the old line's checkout (design §5).
//   materialize --product <p> --dir <dir> [--key-prefix _dry/]
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';

const { values: a } = parseArgs({ options: { product: { type: 'string' }, dir: { type: 'string' }, 'key-prefix': { type: 'string', default: '' } } });
if (!a.product || !a.dir) { console.error('usage: materialize --product <p> --dir <dir> [--key-prefix _dry/]'); process.exit(2); }
const kp = a['key-prefix'];
const m = await manifest.load(a.product, kp);
if (!m) { console.error(`[materialize] no manifest for ${a.product} — bootstrap first`); process.exit(1); }
const sha = (b) => createHash('sha256').update(b).digest('hex');
const paths = Object.keys(m.files);
let reused = 0;
const { errors } = await r2.parallel(paths, 16, async (p) => {
  const file = join(a.dir, p);
  if (existsSync(file) && sha(readFileSync(file)) === m.files[p][0]) { reused++; return; }
  const o = await r2.get(kp + p);
  if (!o) throw new Error('missing in R2');
  if (sha(o.body) !== m.files[p][0]) throw new Error('sha mismatch');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, o.body);
});
for (const e of errors) console.error(`[materialize] ${e.item}: ${e.error.message}`);
console.log(`[materialize] ${a.product}: ${paths.length} files (${reused} already local) · Class B ${r2.stats.classB}`);
if (errors.length) process.exit(1);
