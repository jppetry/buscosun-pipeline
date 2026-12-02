#!/usr/bin/env node
// inputs --dir <tree> --prefixes a/,b/ [--out <inputs.json>]
// Cross-product inputs of a producer, only from R2 (lib/inputs.mjs). A prefix R2 does not serve, a missing manifest or an
// unreadable file fails the step. --out gets `{ "<prefix>": "R2 <product>@<manifest time>" }` for the manifest's `inputs`.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { syncInputs } from '../lib/inputs.mjs';

const { values: a } = parseArgs({ options: { dir: { type: 'string' }, prefixes: { type: 'string' }, out: { type: 'string' } } });
if (!a.dir || !a.prefixes) { console.error('usage: inputs --dir <tree> --prefixes a/,b/ [--out f]'); process.exit(2); }
const prefixes = a.prefixes.split(',').filter(Boolean);
try {
  let r;
  // While an owner publishes, a pointer can be newer than its manifest or an old slot already gone: read the manifests again.
  for (let i = 1; ; i++) {
    try { r = await syncInputs(prefixes, a.dir); break; } catch (e) {
      if (i === 6 || !/unreadable/.test(e.message)) throw e;
      console.log(`[inputs] ${e.message} — again in 10 s`);
      await new Promise((ok) => setTimeout(ok, 10_000));
    }
  }
  for (const [pre, owner] of Object.entries(r.owners)) console.log(`[inputs] ${pre}: R2 (${owner})`);
  console.log(`[inputs] ${r.files} files (${r.staticFiles} static), ${r.reused} reused, ${r.fetched} fetched, ${r.pruned} stale removed`);
  if (a.out) writeFileSync(a.out, JSON.stringify(Object.fromEntries(Object.entries(r.owners).map(([pre, o]) => [pre, `R2 ${o}@${r.stamps[o]}`]))));
} catch (e) { console.error(`[inputs] ${e.message}`); process.exit(1); }
