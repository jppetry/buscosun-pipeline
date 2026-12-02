#!/usr/bin/env node
// glacier-view --data <root> [--view <root>] [--key-prefix _dry/] [--etags <file>]
// The glacier tree as the old line's jobs see it, from R2:
//   --data  <root>/glacier/v1/** of `main`: every glacier line's manifest (glacier-*.json with a `line`), the shared
//           pointers index/status (direct GET; their ETags go to --etags for the If-Match write), and the product
//           `static` (snow/static/{cells,clim}) — like the old line's sparse checkout `glacier`
//   --view  additionally <root>/glacier/v1/static/<build>/ (the build index.json names, from `static`),
//           like the old line's `view/` (data + static-branch)
// Files already present with the manifest's sha are reused (actions/cache), so a warm run costs a few GETs.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as r2 from '../lib/r2.mjs';
import * as manifest from '../lib/manifest.mjs';
import { materializeManifest } from '../lib/materialize.mjs';

const { values: a } = parseArgs({ options: { data: { type: 'string' }, view: { type: 'string' }, 'key-prefix': { type: 'string', default: '' }, etags: { type: 'string' } } });
if (!a.data) { console.error('usage: glacier-view --data <root> [--view <root>] [--key-prefix _dry/] [--etags f]'); process.exit(2); }
const KP = a['key-prefix'];
const log = (m) => console.log(`[glacier-view] ${m}`);
const PRODUCTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'products');
const lines = readdirSync(PRODUCTS).filter((f) => /^glacier-.+\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(PRODUCTS, f), 'utf8'))).filter((p) => p.line);
let failed = 0;
for (const p of lines) {
  const m = await manifest.load(p.name, KP);
  if (!m) { log(`${p.name}: no manifest under '${KP || '/'}' — README "Recovery"`); failed++; continue; }
  const r = await materializeManifest(m, a.data, { keyPrefix: KP, prune: p.prefixes });
  for (const e of r.errors.slice(0, 5)) log(`${p.name} ${e.item}: ${e.error.message}`);
  failed += r.errors.length;
  log(`${p.name}: ${r.files} files (${r.reused} reused, ${r.fetched} fetched)`);
}
const etags = {};
for (const p of ['glacier/v1/index.json', 'glacier/v1/status.json']) {
  const o = await r2.get(KP + p);
  if (!o) { log(`${p}: absent`); continue; }
  mkdirSync(dirname(join(a.data, p)), { recursive: true });
  writeFileSync(join(a.data, p), o.body);
  etags[p] = o.etag;
}
if (a.etags) writeFileSync(a.etags, JSON.stringify(etags));
// Hand-built parts of glacier/ (built locally, never by a cron) and, for the view, the static build.
const stat0 = await manifest.load('static');
if (!stat0) { log('no manifest for static — README "Recovery"'); process.exit(1); }
const s1 = await materializeManifest(stat0, a.data, { filter: (p) => p.startsWith('glacier/v1/snow/static/') });
failed += s1.errors.length;
if (a.view) {
  const idx = JSON.parse(readFileSync(join(a.data, 'glacier/v1/index.json'), 'utf8'));
  const build = idx?.static?.build;
  if (!build) { log('index.json names no static build'); process.exit(1); }
  // static builds are kept next to the data (cached) and copied into a fresh view, so the view never carries stale files
  const stat = join(a.data, '..', 'static');
  const s2 = await materializeManifest(stat0, stat, { filter: (p) => p.startsWith(`glacier/v1/static/${build}/`), prune: ['glacier/v1/static/'] });
  rmSync(a.view, { recursive: true, force: true });
  mkdirSync(join(a.view, 'glacier/v1'), { recursive: true });
  cpSync(join(a.data, 'glacier/v1'), join(a.view, 'glacier/v1'), { recursive: true });
  if (s2.files) cpSync(join(stat, 'glacier/v1/static'), join(a.view, 'glacier/v1/static'), { recursive: true });
  failed += s2.errors.length;
  if (!s2.files) { log(`static build ${build} is not in the product static — publish it there (README "Static files")`); process.exit(1); }
  log(`view: static ${build} (${s2.files} files)`);
}
log(`Class B ${r2.stats.classB}${failed ? ` · ${failed} problems` : ''}`);
if (failed) process.exit(1);
if (!existsSync(join(a.data, 'glacier/v1/index.json'))) { log('glacier/v1/index.json missing'); process.exit(1); }
