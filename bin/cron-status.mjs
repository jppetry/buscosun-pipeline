#!/usr/bin/env node
// cron-status <product> — last step of a cron job: appends one row to `_status/<product>.json` (newest 500 rows):
// requests per source group and R2 operations of this job, from the fetch meter (METER_LOG; the producer and
// bin/publish.mjs run with NODE_OPTIONS=--import=lib/fetch-meter.mjs). Costs 1 GET + 1 PUT per run.
import * as r2 from '../lib/r2.mjs';
import { MUTABLE } from '../lib/cachePolicy.mjs';
import { meterSummary } from '../lib/meter.mjs';

const product = process.argv[2];
if (!product) { console.error('usage: cron-status <product>'); process.exit(2); }
const hours = meterSummary(process.env.METER_LOG);
const counts = {}, bad = {};
for (const h of Object.values(hours)) for (const [g, b] of Object.entries(h)) {
  counts[g] = (counts[g] ?? 0) + b.n;
  for (const [k, v] of Object.entries(b)) if (k !== 'n') bad[`${g} ${k}`] = (bad[`${g} ${k}`] ?? 0) + v;
}
const row = { at: new Date().toISOString(), job: process.env.GITHUB_RUN_ID ?? 'local', outcome: process.env.JOB_OUTCOME ?? null, counts, ...(Object.keys(bad).length ? { bad } : {}) };
const key = `_status/${product}.json`;
let doc = { schema: 1, product, kind: 'cron', runs: [] };
try { const o = await r2.get(key); if (o) { const d = JSON.parse(o.body); if (Array.isArray(d.runs)) doc = d; } } catch { /* start fresh */ }
doc.runs = [row, ...doc.runs].slice(0, 500);
doc.updatedAt = row.at;
await r2.put(key, JSON.stringify(doc) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
console.log(`[${product}] ${Object.entries(counts).map(([g, n]) => `${g} ${n}`).join(' · ') || 'no requests metered'}`);
