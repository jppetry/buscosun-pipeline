#!/usr/bin/env node
// dry-diff <snapshot A> <snapshot B> [--json]
// Two dry runs of the same cycle (bin/dry-snapshot.mjs): which files did each write, and are they the same? Per product:
//   byte-equal · equal except clock fields (the rules of `compare`: lib/docdiff.mjs + `compareIgnore`) · differ · only in
//   one run. Files a run left as they were (same sha as its own start state) are no result of the run and are not compared,
//   unless the other run changed them. Exit 1 when something differs or is one-sided.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadProduct } from '../lib/cachePolicy.mjs';
import { diffRuns } from '../lib/drydiff.mjs';

const [A, B] = process.argv.slice(2).filter((x) => !x.startsWith('--'));
if (!A || !B) { console.error('usage: dry-diff <snapshot A> <snapshot B>'); process.exit(2); }
const names = (d) => readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
const doc = (d, p) => (existsSync(join(d, `${p}.json`)) ? JSON.parse(readFileSync(join(d, `${p}.json`), 'utf8')) : null);
const bytes = (d) => (f) => (existsSync(join(d, 'files', f)) ? readFileSync(join(d, 'files', f)) : null);
let bad = 0;
const all = {};
for (const p of [...new Set([...names(A), ...names(B)])].sort()) {
  const a = doc(A, p), b = doc(B, p);
  if (!a || !b) { console.log(`${p}: only in ${a ? 'A' : 'B'}`); bad++; continue; }
  const r = diffRuns(a, b, { product: loadProduct(p), bytesA: bytes(A), bytesB: bytes(B) });
  all[p] = r;
  const n = r.differ.length + r.onlyA.length + r.onlyB.length;
  bad += n;
  console.log(`${p}: ${r.checked} written files · ${r.equal} byte-equal · ${r.clock} equal except clock fields · ${r.differ.length} differ · only A ${r.onlyA.length} · only B ${r.onlyB.length} · start state ${r.sameBase ? 'same' : `differs in ${r.baseDiff} files`}`);
  const ia = a.inputs ?? {}, ib = b.inputs ?? {};
  for (const k of new Set([...Object.keys(ia), ...Object.keys(ib)])) if (JSON.stringify(ia[k]) !== JSON.stringify(ib[k])) console.log(`   other input: ${k} ${JSON.stringify(ia[k])} vs ${JSON.stringify(ib[k])}`);
  for (const x of [...r.differ, ...r.onlyA.map((f) => `only A: ${f}`), ...r.onlyB.map((f) => `only B: ${f}`)].slice(0, 15)) console.log(`   ${x}`);
}
if (process.argv.includes('--json')) console.log(JSON.stringify(all));
process.exit(bad ? 1 : 0);
