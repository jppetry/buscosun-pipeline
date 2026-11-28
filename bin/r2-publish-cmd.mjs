#!/usr/bin/env node
// R2_PUBLISH_CMD of the long-running mirrors (design §5 pattern S): `r2-publish-cmd.mjs <dir> <product>`.
// Called by radar-mirror.mjs / obs-mirror.mjs (PUBLISH_TARGET=r2) once per slot instead of commit/push.
// Last stdout line is JSON `{ "changed": n, ... }` — the mirror reads it. Everything else goes to stderr.
//
// Env: R2_STATE_DIR (local manifest cache + run totals), R2_INPUT_REFRESH_DIR (old-line sparse clone of the inputs,
// refreshed after each publish, at most every R2_INPUT_REFRESH_SEC), R2_STATUS_EVERY_SEC (default 600: then
// `_status/<product>.json` with totals and the fetch meter is written), METER_LOG (lines of lib/fetch-meter.mjs).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as r2 from '../lib/r2.mjs';
import { MUTABLE } from '../lib/cachePolicy.mjs';
import { publish } from './publish.mjs';
import { meterSummary } from '../lib/meter.mjs';

const [dir, product] = process.argv.slice(2);
if (!dir || !product) { console.error('usage: r2-publish-cmd <dir> <product>'); process.exit(2); }
const stateDir = process.env.R2_STATE_DIR || join(dir, '..', 'r2-state');
mkdirSync(stateDir, { recursive: true });
const totalsFile = join(stateDir, `${product}-totals.json`);
const readJson = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return d; } };
const err = (m) => process.stderr.write(`[r2-publish] ${m}\n`);

const t0 = Date.now();
let res;
try {
  res = await publish({ product, dir, keyPrefix: process.env.R2_KEY_PREFIX ?? '', stateFile: join(stateDir, `${product}-manifest.json`), quiet: true, run: process.env.GITHUB_RUN_ID ?? 'local' });
} catch (e) {
  err(`FAILED: ${e.message}`);
  process.exit(1);
}

const totals = readJson(totalsFile, { product, job: process.env.GITHUB_RUN_ID ?? 'local', startedAt: new Date().toISOString(), publishes: 0, noops: 0, uploaded: 0, timestampOnly: 0, deleted: 0, immutableRewritten: 0, classA: 0, classB: 0, bytesUp: 0, lastStatusAt: 0, lastInputsAt: 0 });
totals.publishes++;
if (!res.changed) totals.noops++;
totals.uploaded += res.changed; totals.timestampOnly += res.kept; totals.deleted += res.deleted; totals.immutableRewritten += res.immutableRewritten;
totals.classA += res.stats.classA; totals.classB += res.stats.classB; totals.bytesUp += res.stats.bytesUp;
totals.lastPublishAt = new Date().toISOString(); totals.lastPublishMs = Date.now() - t0;
totals.lastMessage = (process.env.R2_PUBLISH_MESSAGE ?? '').slice(0, 120);

// Inputs of other products from the old line (E-R2-4): refresh the read-only sparse clone like the old line's
// fetch before each push, at most every R2_INPUT_REFRESH_SEC.
const inDir = process.env.R2_INPUT_REFRESH_DIR;
const refreshMs = Number(process.env.R2_INPUT_REFRESH_SEC ?? 120) * 1000;
if (inDir && existsSync(join(inDir, '.git')) && Date.now() - totals.lastInputsAt >= refreshMs) {
  try {
    const g = (args) => execFileSync('git', ['-C', inDir, '-c', 'credential.helper=', ...args], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', NODE_OPTIONS: '' } });
    g(['fetch', '-q', '--depth=1', '--filter=blob:none', 'origin', 'main']);
    g(['checkout', '-q', '--detach', 'FETCH_HEAD']);
    totals.lastInputsAt = Date.now();
    totals.inputsSha = execFileSync('git', ['-C', inDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch (e) { err(`inputs refresh failed (${String(e.stderr ?? e.message).split('\n')[0].slice(0, 120)}) — keep previous`); }
}

const everyMs = Number(process.env.R2_STATUS_EVERY_SEC ?? 600) * 1000;
if (Date.now() - totals.lastStatusAt >= everyMs) {
  totals.lastStatusAt = Date.now();
  const status = { schema: 1, product, updatedAt: new Date().toISOString(), totals: { ...totals, lastStatusAt: undefined, lastInputsAt: undefined }, meter: meterSummary(process.env.METER_LOG) };
  try {
    await r2.put(`${process.env.R2_KEY_PREFIX ?? ''}_status/${product}.json`, JSON.stringify(status, null, 1) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
    totals.classA++;
  } catch (e) { err(`status write failed: ${e.message}`); }
}
writeFileSync(totalsFile, JSON.stringify(totals));
console.log(JSON.stringify({ changed: res.changed, kept: res.kept, deleted: res.deleted, ms: Date.now() - t0 }));
