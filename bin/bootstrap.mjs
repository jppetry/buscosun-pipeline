#!/usr/bin/env node
// Seed stage 2 (design §8): copy a product's current prefix from the old line into R2 and write
// its first manifest (flag `bootstrap`). From then on the R2 line writes the product itself.
//   bootstrap --product <p> [--sha <old-line sha>] [--key-prefix _dry/] [--work <dir>] [--if-missing]
// --if-missing: only when the product has no manifest yet (first live run of a cron product bootstraps itself).
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { loadProduct } from '../lib/cachePolicy.mjs';
import { checkout, headSha } from '../lib/oldline.mjs';
import { publish } from './publish.mjs';
import * as manifest from '../lib/manifest.mjs';

const { values: a } = parseArgs({ options: { product: { type: 'string' }, sha: { type: 'string' }, 'key-prefix': { type: 'string', default: '' }, work: { type: 'string' }, 'if-missing': { type: 'boolean', default: false } } });
if (!a.product) { console.error('usage: bootstrap --product <p> [--sha <sha>] [--key-prefix _dry/]'); process.exit(2); }
const product = loadProduct(a.product);
if (a['if-missing'] && await manifest.load(a.product, a['key-prefix'])) { console.log(`[bootstrap] ${a.product}: manifest present — nothing to do`); process.exit(0); }
const sha = a.sha ?? headSha('main');
const dir = a.work ?? mkdtempSync(join(tmpdir(), `boot-${a.product}-`));
console.log(`[bootstrap] ${a.product} from old line @${sha.slice(0, 8)}`);
checkout({ dir, sha, paths: product.prefixes });
await publish({ product: a.product, dir, keyPrefix: a['key-prefix'], bootstrap: true, run: `bootstrap@${sha.slice(0, 8)}` })
  .catch((e) => { console.error(`[bootstrap] FAILED: ${e.message}`); process.exit(1); });
