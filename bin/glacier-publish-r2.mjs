#!/usr/bin/env node
// glacier-publish-r2 --line <l> --app <buscosun-web dir> --data <view root> --src <out> [--index-patch f] [--status-patch f]
//                    [--key-prefix _dry/] [--etags <file>] [--run id]
//
// Publishes one glacier line to R2 with the producer's own publisher, unchanged: `glacier-publish.mjs` runs against a
// throw-away local Git remote that holds the R2 state of `glacier/v1` (as the old line's `main` would), so copying,
// pruning (GLACIER_POLICIES) and the RFC 7396 patches of index/status are the producer's. Then:
//   1. R2 retention of the product (`r2Retention`, E-R2-3) on the result tree
//   2. bin/publish.mjs for the line's own prefixes (data → line pointers → deletes of the previous run → manifest)
//   3. the shared pointers glacier/v1/{index,status}.json, only if their bytes changed, with If-Match on the ETag read
//      before the run (If-None-Match:* if absent). 412 = another line wrote in between → re-read, re-run the publisher on
//      the fresh pointers (step 2 is then a no-op by hash), at most 6 attempts — the R2 form of the old line's push retry.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import * as r2 from '../lib/r2.mjs';
import { loadProduct, MUTABLE } from '../lib/cachePolicy.mjs';
import { publish } from './publish.mjs';
import { load as loadManifest, save as saveManifest, gitBlobSha } from '../lib/manifest.mjs';

const { values: a } = parseArgs({ options: {
  line: { type: 'string' }, app: { type: 'string' }, data: { type: 'string' }, src: { type: 'string' },
  'index-patch': { type: 'string' }, 'status-patch': { type: 'string' }, 'key-prefix': { type: 'string', default: '' },
  etags: { type: 'string' }, run: { type: 'string' },
} });
if (!a.line || !a.app || !a.data || !a.src) { console.error('usage: glacier-publish-r2 --line <l> --app <dir> --data <root> --src <out> [...]'); process.exit(2); }
const log = (m) => console.log(`[glacier-r2] ${m}`);
const KP = a['key-prefix'];
const ROOT = 'glacier/v1';
const SHARED = [`${ROOT}/index.json`, `${ROOT}/status.json`];
const product = loadProduct(`glacier-${a.line}`);
const data = resolve(a.data);
const etags = a.etags && existsSync(a.etags) ? JSON.parse(readFileSync(a.etags, 'utf8')) : {};
const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=r2-glacier', '-c', 'user.email=r2-glacier@localhost', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 << 20 }).trim();

function runPublisher() {
  const work = mkdtempSync(join(tmpdir(), `glacier-${a.line}-`));
  const seed = join(work, 'seed'), bare = join(work, 'remote.git'), repo = join(work, 'repo');
  // The old line's `main` never carries static/ (that lives on the branch `glacier`).
  mkdirSync(join(seed, ROOT), { recursive: true });
  cpSync(join(data, ROOT), join(seed, ROOT), { recursive: true, filter: (s) => !s.startsWith(join(data, ROOT, 'static')) });
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'R2 state');
  git(work, 'clone', '-q', '--bare', seed, bare);
  git(work, 'clone', '-q', `file://${bare.replace(/\\/g, '/')}`, repo);
  const args = [join(resolve(a.app), 'scripts/glacier/glacier-publish.mjs'), `--repo=${repo}`, `--line=${a.line}`, `--src=${resolve(a.src)}`,
    `--message=glacier(${a.line}): r2 ${new Date().toISOString().slice(0, 16)}Z`];
  if (a['index-patch'] && existsSync(a['index-patch'])) args.push(`--index-patch=${resolve(a['index-patch'])}`);
  if (a['status-patch'] && existsSync(a['status-patch'])) args.push(`--status-patch=${resolve(a['status-patch'])}`);
  let out;
  try {
    out = execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 'r2-glacier', GIT_AUTHOR_EMAIL: 'r2-glacier@localhost', GIT_COMMITTER_NAME: 'r2-glacier', GIT_COMMITTER_EMAIL: 'r2-glacier@localhost' } });
  } catch (e) { throw new Error(`glacier-publish.mjs failed (exit ${e.status})`); }
  const res = JSON.parse(out.trim().split('\n').at(-1));
  if (res.failed) throw new Error('glacier-publish.mjs: every attempt failed');
  // the repo work tree is the pushed state (glacier-publish checks out the fresh base, commits, pushes HEAD)
  return { res, repo, work };
}

function retention(tree) {
  const r = product.r2Retention;
  if (!r) return 0;
  let n = 0;
  const now = Date.now();
  for (const { dir, re } of r.dirs) {
    const abs = join(tree, dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs)) {
      const m = new RegExp(re).exec(name);
      if (!m) continue;
      const s = m[1];
      const t = Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10));
      if (now - t > r.keepMs) { rmSync(join(abs, name), { recursive: true, force: true }); n++; }
    }
  }
  return n;
}

const written = [];
for (let attempt = 1; attempt <= 6; attempt++) {
  const { res, repo, work } = runPublisher();
  if (res.unchanged) { log(`${a.line}: publisher found nothing new`); rmSync(work, { recursive: true, force: true }); process.exit(0); }
  const pruned = retention(repo);
  if (pruned) log(`${a.line}: R2 retention removed ${pruned} entries older than ${product.r2Retention.keepMs / 3.6e6} h (E-R2-3)`);
  await publish({ product: `glacier-${a.line}`, dir: repo, keyPrefix: KP, run: a.run });
  let conflict = false;
  for (const p of SHARED) {
    const next = existsSync(join(repo, p)) ? readFileSync(join(repo, p)) : null;
    const base = existsSync(join(data, p)) ? readFileSync(join(data, p)) : null;
    if (!next || (base && Buffer.compare(next, base) === 0)) continue;
    const cond = etags[p] ? { ifMatch: etags[p] } : { ifNoneMatch: '*' };
    try {
      etags[p] = await r2.put(KP + p, next, { contentType: 'application/json', cacheControl: MUTABLE, ...cond });
      writeFileSync(join(data, p), next);
      written.push([p, next]);
      log(`${p}: written (${cond.ifMatch ? 'If-Match' : 'If-None-Match'})`);
    } catch (e) {
      if (e.status !== 412) throw e;
      conflict = true;
      log(`${p}: 412 — another glacier line wrote it, re-reading (attempt ${attempt})`);
      for (const q of SHARED) { const o = await r2.get(KP + q); if (o) { writeFileSync(join(data, q), o.body); etags[q] = o.etag; } }
      break;
    }
  }
  rmSync(work, { recursive: true, force: true });
  if (a.etags) writeFileSync(a.etags, JSON.stringify(etags));
  // The glacier-shared manifest names the bytes R2 holds for the shared pointers (compare, integrity); the lines write
  // the pointers themselves, so the writer updates the two entries (last writer wins, like the pointers).
  if (written.length) {
    const sm = await loadManifest('glacier-shared', KP);
    if (sm) {
      for (const [p, buf] of written) sm.files[p] = [r2.sha256(buf), buf.length, null, gitBlobSha(buf)];
      sm.updated = new Date().toISOString();
      await saveManifest(sm, KP);
    }
    written.length = 0;
  }
  if (!conflict) { log(`${a.line}: published · Class A ${r2.stats.classA}, Class B ${r2.stats.classB}`); process.exit(0); }
  await new Promise((r) => setTimeout(r, 2000 * attempt));
}
console.error('[glacier-r2] shared pointers: 6 conflicts in a row — giving up');
process.exit(1);
