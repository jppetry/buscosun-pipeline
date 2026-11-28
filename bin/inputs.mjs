#!/usr/bin/env node
// inputs --dir <tree> --old <old-line checkout> --prefixes a/,b/ [--out <inputs.json>]
// Cross-product inputs of a producer (E-R2-4): every prefix whose product is live on R2 (products/live.json `onR2`)
// is materialised from that product's R2 manifest (sha-checked, cached files reused, stale ones pruned); every other
// prefix is copied from the old line's read-only checkout. --out gets `{ "<prefix>": "R2 <product>" | "old line <sha>" }`
// for the manifest's `inputs`.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as manifest from '../lib/manifest.mjs';
import { materializeManifest } from '../lib/materialize.mjs';

const { values: a } = parseArgs({ options: { dir: { type: 'string' }, old: { type: 'string' }, prefixes: { type: 'string' }, out: { type: 'string' } } });
if (!a.dir || !a.prefixes) { console.error('usage: inputs --dir <tree> --old <checkout> --prefixes a/,b/ [--out f]'); process.exit(2); }
const P = join(dirname(fileURLToPath(import.meta.url)), '..', 'products');
const live = JSON.parse(readFileSync(join(P, 'live.json'), 'utf8')).onR2;
const products = readdirSync(P).filter((f) => f.endsWith('.json') && f !== 'live.json').map((f) => JSON.parse(readFileSync(join(P, f), 'utf8')));
const covers = (pre, x) => (pre.endsWith('/') ? x.startsWith(pre) : x === pre);
const oldSha = a.old && existsSync(join(a.old, '.git')) ? execFileSync('git', ['-C', a.old, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() : null;
const record = {};
let failed = 0;
for (const pre of a.prefixes.split(',').filter(Boolean)) {
  const isLive = live.some((l) => covers(l, pre) || covers(pre, l));
  const owner = products.find((p) => p.name !== 'seed' && (p.prefixes ?? []).some((x) => covers(x, pre) || covers(pre, x)));
  if (isLive && owner) {
    const m = await manifest.load(owner.name);
    if (!m) { console.log(`[inputs] ${pre}: ${owner.name} has no manifest — falling back to the old line`); }
    else {
      // the owner's files plus seeded files below the prefix (static catalogues), stale local files pruned against both
      const seed = await manifest.load('seed');
      const inPre = (p) => p.startsWith(pre);
      const r = await materializeManifest(m, a.dir, { filter: inPre });
      // seeded files below the prefix, except those the seed hands to their cron owner (ownedBy) — the owner's manifest has them
      const owned = Object.keys(products.find((p) => p.name === 'seed')?.ownedBy ?? {});
      const seedPick = (p) => inPre(p) && !owned.some((o) => p.startsWith(o));
      const s = seed ? await materializeManifest(seed, a.dir, { filter: seedPick }) : { files: 0, errors: [] };
      const keep = new Set([...Object.keys(m.files).filter(inPre), ...Object.keys(seed?.files ?? {}).filter(seedPick)]);
      let pruned = 0;
      for (const rel of Object.keys(manifest.walk(a.dir, [pre]))) if (!keep.has(rel)) { rmSync(join(a.dir, rel), { force: true }); pruned++; }
      failed += r.errors.length + s.errors.length;
      record[pre] = `R2 ${owner.name}`;
      console.log(`[inputs] ${pre}: R2 (${owner.name}${s.files ? ` + ${s.files} seeded` : ''}) ${r.files} files, ${r.reused} reused, ${r.fetched} fetched${pruned ? `, ${pruned} stale removed` : ''}`);
      continue;
    }
  }
  if (!a.old || !existsSync(join(a.old, pre))) { console.log(`[inputs] ${pre}: not in the old-line checkout`); failed++; continue; }
  const dst = join(a.dir, pre);
  rmSync(dst, { recursive: true, force: true });
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(join(a.old, pre), dst, { recursive: true });
  record[pre] = `old line ${oldSha?.slice(0, 12) ?? '?'}`;
  console.log(`[inputs] ${pre}: old line @${oldSha?.slice(0, 8) ?? '?'}`);
}
if (a.out) writeFileSync(a.out, JSON.stringify(record));
if (failed) process.exit(1);
