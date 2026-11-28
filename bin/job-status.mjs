#!/usr/bin/env node
// job-status <product> — last step of a long-running job: writes `_status/<product>.json` once more with the job's
// totals (R2_STATE_DIR/<product>-totals.json) and the fetch meter (METER_LOG), and prints a one-line summary.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import * as r2 from '../lib/r2.mjs';
import { MUTABLE } from '../lib/cachePolicy.mjs';
import { meterSummary } from '../lib/meter.mjs';

const product = process.argv[2];
const stateDir = process.env.R2_STATE_DIR;
const f = stateDir && join(stateDir, `${product}-totals.json`);
const totals = f && existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
const meter = meterSummary(process.env.METER_LOG);
const status = { schema: 1, product, final: true, updatedAt: new Date().toISOString(), job: process.env.GITHUB_RUN_ID ?? 'local', totals, meter };
await r2.put(`_status/${product}.json`, JSON.stringify(status, null, 1) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
const sum = (k) => Object.values(meter).reduce((s, h) => s + (h[k]?.n ?? 0), 0);
console.log(`[${product}] publishes ${totals?.publishes ?? 0} (noop ${totals?.noops ?? 0}) · files up ${totals?.uploaded ?? 0} · timestamp-only skipped ${totals?.timestampOnly ?? 0} · deleted ${totals?.deleted ?? 0} · Class A ${(totals?.classA ?? 0) + 1} · geosphere ${sum('geosphere')} · dwd ${sum('dwd')} · meteoswiss ${sum('meteoswiss')} requests`);
