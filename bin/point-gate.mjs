#!/usr/bin/env node
// point-gate --tier t1|t2|t3 [--dir tree] [--steps <input>] — between the cube step and the publish (point.yml).
// Reads the run document the cube step has just written (git status of the tree) and refuses to publish a tier without a
// core source (rules and the case behind them: lib/holdings.mjs). Exit 1 = the job fails, nothing is published, the live
// run stays, and point-watchdog starts the tier once more on another runner. A ledger that cannot be read, a run with a
// step range or repo variable POINT_GATE=0 never stops a publish. 1 Class B.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadLedger, tierSig } from '../lib/ledger.mjs';
import { expectedNet, gateTier, gapText } from '../lib/holdings.mjs';

const { values: a } = parseArgs({ options: { tier: { type: 'string' }, dir: { type: 'string', default: 'tree' }, steps: { type: 'string', default: '' } } });
if (!['t1', 't2', 't3'].includes(a.tier)) { console.error('usage: point-gate --tier t1|t2|t3 [--dir tree] [--steps s]'); process.exit(2); }
const log = (m) => console.log(`[point-gate] ${a.tier}: ${m}`);
if (process.env.POINT_GATE === '0') { log('switched off (POINT_GATE=0)'); process.exit(0); }
if (a.steps) { log('step range — not checked'); process.exit(0); }

const dir = resolve(a.dir);
const changed = execFileSync('git', ['status', '--porcelain', '-uall', '--', 'point'], { cwd: dir, encoding: 'utf8', maxBuffer: 256 << 20 })
  .split('\n').map((l) => /point\/(\d{10})\/run\.json$/.exec(l)?.[1]).filter(Boolean).sort();
const run = changed.at(-1);
if (!run) { log('no run document written by the cube step — nothing to check'); process.exit(0); }
const sig = tierSig(JSON.parse(readFileSync(join(dir, 'point', run, 'run.json'), 'utf8')), a.tier);
let live = null, ref = null;
try { live = JSON.parse(readFileSync(join(dir, 'point', 'index.json'), 'utf8')).latestByTier?.[a.tier] ?? null; } catch { /* first run */ }
try { ref = expectedNet((await loadLedger('point')).doc.runs, a.tier, { exclude: run }); } catch (e) { console.log(`::warning title=point-gate::ledger unreadable: ${e.message}`); }

const v = gateTier({ tier: a.tier, run, sig, ref, live, now: Date.now() });
log(`run ${run} · live ${live?.run ?? '—'} · ${v.gaps.length ? `short: ${v.gaps.map(gapText).join(', ')}` : 'holdings as usual'}${v.why ? ` · ${v.why}` : ''}`);
if (!v.ok) { console.log(`::error title=point-gate::${a.tier} ${run} not published: ${v.why}`); process.exit(1); }
if (v.gaps.some((g) => !g.flaky)) console.log(`::warning title=point-gate::${a.tier} ${run} published with a short source: ${v.gaps.filter((g) => !g.flaky).map(gapText).join(', ')}`);
