#!/usr/bin/env node
// bootstrap --product <p> --key-prefix <target> [--from r2|empty|old|<prefix/>] [--only <path prefix>]
// Gives a product a state under a key prefix: objects, manifest and a copy of that manifest (`<p>.base.json`, what
// bin/dry-snapshot.mjs takes the run's changes against).
//   --from r2 (default)  copy of the live R2 product (server-side) — the start state of every dry run (target _dry/…, _test/…)
//   --from <prefix/>     copy of another copy, e.g. --from _backup/ --key-prefix '' restores a product from a backup
//   --only a/b/          copy only these paths (a backup of hand-built files inside another product)
//   --from empty         an empty manifest: the product is rebuilt by its producer from nothing (recovery)
//   --from old [--sha s] copy from the old line: manual dev tool, only with OLD_LINE=1 (seed stage 2, design §8)
// A live target (--key-prefix '') needs --live: it overwrites what the app reads. No workflow does that.
import { cpSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';
import { loadProduct } from '../lib/cachePolicy.mjs';

/** Manifest files of a target after a copy: the copied ones win, everything else of the target stays. */
export const mergeFiles = (target, copied) => ({ ...(target?.files ?? {}), ...copied.files });

/** Server-side copy of a product between key prefixes. Files that vanish meanwhile (the live product moves on) → re-read. */
export async function copyProduct({ product, from = '', to, only = '', log = console.log }) {
  if (from === to) throw new Error('source and target are the same');
  const done = {}; // path → sha already copied
  for (let attempt = 1; attempt <= 4; attempt++) {
    const m = await manifest.load(product, from);
    if (!m) throw new Error(`no manifest for ${product} under '${from || '/'}'`);
    if (only) m.files = Object.fromEntries(Object.entries(m.files).filter(([p]) => p.startsWith(only)));
    if (!Object.keys(m.files).length) throw new Error(`${product}: nothing to copy${only ? ` under ${only}` : ''}`);
    const todo = Object.keys(m.files).filter((p) => done[p] !== m.files[p][0]);
    const { errors } = await r2.parallel(todo, 24, async (p) => { await r2.copy(from + p, to + p); done[p] = m.files[p][0]; });
    const now = errors.length ? null : await manifest.load(product, from);
    if (now && now.updated === m.updated) {
      // a restore into the live product or of a part keeps what the target already lists
      const tgt = only || !to ? await manifest.load(product, to) : null;
      const next = { ...m, files: mergeFiles(tgt, m), pendingDelete: tgt?.pendingDelete?.filter((e) => !m.files[Array.isArray(e) ? e[0] : e]) ?? [], bootstrap: true, inputs: { ...(m.inputs ?? {}), copyOf: `${from || '/'} ${m.updated}` } };
      await manifest.save(next, to);
      await r2.put(manifest.baseKey(product, to), JSON.stringify({ schema: 1, product, files: m.files }) + '\n', { contentType: 'application/json', cacheControl: 'no-store' });
      log(`[bootstrap] ${product}: ${Object.keys(m.files).length} files from '${from || '/'}' to '${to || '/'}' · Class A ${r2.stats.classA}`);
      return next;
    }
    log(`[bootstrap] ${product}: the source moved on${errors.length ? ` (${errors.length} files gone)` : ''} — again`);
  }
  throw new Error(`${product}: the source changed in four attempts`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values: a } = parseArgs({ options: { product: { type: 'string' }, sha: { type: 'string' }, from: { type: 'string', default: 'r2' }, 'key-prefix': { type: 'string' }, work: { type: 'string' }, only: { type: 'string', default: '' }, 'if-missing': { type: 'boolean', default: false }, live: { type: 'boolean', default: false } } });
  const to = a['key-prefix'];
  if (!a.product || to === undefined || (to === '' && !a.live)) { console.error("usage: bootstrap --product <p> --key-prefix <_dry/|_test/|_backup/…> [--from r2|empty|old|<prefix/>] (live target: --key-prefix '' --live)"); process.exit(2); }
  loadProduct(a.product);
  try {
    if (a['if-missing'] && await manifest.load(a.product, to)) { console.log(`[bootstrap] ${a.product}: manifest present — nothing to do`); process.exit(0); }
    if (a.from === 'empty') {
      if (await manifest.load(a.product, to)) throw new Error('a manifest exists — its files would lose their owner; publish over it instead');
      await manifest.save({ schema: 1, product: a.product, run: 'empty', updated: new Date().toISOString(), bootstrap: true, files: {}, pendingDelete: [] }, to);
      console.log(`[bootstrap] ${a.product}: empty manifest under '${to || '/'}'`);
    } else if (a.from === 'old') {
      const { requireDevOldLine, checkout, headSha } = await import('../lib/oldline.mjs');
      requireDevOldLine('bootstrap --from old');
      const { publish } = await import('./publish.mjs');
      const sha = a.sha ?? headSha('main');
      const dir = a.work ?? mkdtempSync(join(tmpdir(), `boot-${a.product}-`));
      console.log(`[bootstrap] ${a.product} from old line @${sha.slice(0, 8)}`);
      const product = loadProduct(a.product);
      const glacier = product.branches?.glacier ?? []; // prefixes that live on the old line's branch `glacier`
      checkout({ dir: join(dir, 'main'), sha, paths: product.prefixes.filter((p) => !glacier.includes(p)) });
      if (glacier.length) {
        checkout({ dir: join(dir, 'glacier'), sha: headSha('glacier'), paths: glacier });
        for (const p of glacier) cpSync(join(dir, 'glacier', p), join(dir, 'main', p), { recursive: true });
      }
      await publish({ product: a.product, dir: join(dir, 'main'), keyPrefix: to, bootstrap: true, run: `bootstrap@${sha.slice(0, 8)}` });
    } else await copyProduct({ product: a.product, from: a.from === 'r2' ? '' : a.from, to, only: a.only });
  } catch (e) { console.error(`[bootstrap] FAILED: ${e.message}`); process.exit(1); }
}
