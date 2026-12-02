#!/usr/bin/env node
// drift --data <buscosun-data checkout> --web <buscosun-web checkout> [--baseline ledger/drift-baseline.json] [--write] [--no-status]
// Drift guard (daily, drift.yml): the old line's deployed workflows (buscosun-data .github/workflows/*.yml) and the
// workflow templates of the producers (buscosun-web scripts/**/workflow-*.yml) against the state the R2 line was last
// aligned with (`ledger/drift-baseline.json`, committed here). Per file sha256, per step (job/name, else id/uses/first
// run line) a hash of its text. New, changed or removed files and steps → `_status/drift.json` with ok:false, one
// annotation per file, exit 1. Nothing else is read; nothing of buscosun-web leaves as text (it will become private):
// its files are reported by path with step positions and hashes only.
// After porting the change (or deciding it needs none): `node bin/drift.mjs --web … --write` and commit the baseline.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { stepsOf, driftOf, withoutSide } from '../lib/drift.mjs';

const { values: a } = parseArgs({ options: { data: { type: 'string' }, web: { type: 'string' }, baseline: { type: 'string' }, write: { type: 'boolean', default: false }, 'no-status': { type: 'boolean', default: false }, 'data-sha': { type: 'string' }, 'web-sha': { type: 'string' } } });
if (!a.web) { console.error('usage: drift --web <dir> [--data <dir>] [--baseline f] [--write] [--no-status]   (without --data the old line is read itself)'); process.exit(2); }
// The old line's workflows: from --data, else read here. Unreachable or gone → a warning, only buscosun-web is checked.
let dataDir = a.data, dataSha = a['data-sha'] ?? null, gone = null;
if (!dataDir) {
  const { reachable, checkout, warnUnreachable, UNREACHABLE } = await import('../lib/oldline.mjs');
  const r = reachable(['main']);
  try {
    if (!r.ok) throw new Error(r.why);
    dataSha = r.shas.main;
    dataDir = checkoutInto(mkdtempSync(join(tmpdir(), 'drift-')), (dir) => checkout({ dir, sha: dataSha, paths: ['.github/workflows/'] }));
  } catch (e) { gone = `${UNREACHABLE}: ${String(e.stderr || e.message).trim().split('\n')[0].slice(0, 160)}`; dataDir = null; warnUnreachable('drift', gone.slice(UNREACHABLE.length + 2)); }
  if (gone && a.write) { console.error('[drift] no baseline written without the old line'); process.exit(1); }
}
function checkoutInto(dir, fn) { fn(dir); return dir; }
const BASE = a.baseline ?? join(fileURLToPath(new URL('..', import.meta.url)), 'ledger', 'drift-baseline.json');
const h = (s) => createHash('sha256').update(s).digest('hex');
const short = (s) => h(s).slice(0, 16);
const log = (m) => console.log(`[drift] ${m}`);

function filesUnder(root, rel, re) {
  const out = [];
  const rec = (r) => {
    const abs = join(root, r);
    if (!existsSync(abs)) return;
    for (const n of readdirSync(abs)) {
      const rr = posix.join(r, n);
      const st = statSync(join(root, rr));
      if (st.isDirectory()) { if (n !== '.git' && n !== 'node_modules') rec(rr); } else if (re.test(rr)) out.push(rr);
    }
  };
  rec(rel);
  return out.sort();
}

/** State of one repo side: { 'side:path': { sha, steps: { keyHash: bodyHash } } } plus labels (public side only). */
function snapshot(side, root, rel, re, isPublic) {
  const files = {}, labels = {};
  for (const p of filesUnder(root, rel, re)) {
    const src = readFileSync(join(root, p), 'utf8').replace(/\r\n/g, '\n'); // same hash on any checkout
    const steps = {};
    stepsOf(src).forEach((s, i) => { const k = short(s.key); steps[k] = short(s.text); labels[`${side}:${p}|${k}`] = isPublic ? s.key : `step ${i + 1} (${s.job})`; });
    files[`${side}:${p}`] = { sha: h(src), steps };
  }
  return { files, labels };
}

const data = gone ? { files: {}, labels: {} } : snapshot('data', dataDir, '.github/workflows', /^\.github\/workflows\/[^/]+\.ya?ml$/, true);
const web = snapshot('web', a.web, 'scripts', /^scripts\/(?:.+\/)?workflow-[^/]+\.ya?ml$/, false);
const now = { schema: 1, files: { ...data.files, ...web.files } };
const labels = { ...data.labels, ...web.labels };

if (a.write) {
  writeFileSync(BASE, JSON.stringify({ ...now, note: 'Drift baseline: the old line\'s workflows and the producers\' templates as the R2 line was last aligned with them. Hashes only. Update with bin/drift.mjs --write after porting a change.', at: new Date().toISOString(), dataSha, webSha: a['web-sha'] ?? null }, null, 1) + '\n');
  log(`baseline written: ${Object.keys(now.files).length} files`);
  process.exit(0);
}
const base = existsSync(BASE) ? JSON.parse(readFileSync(BASE, 'utf8')) : { files: {} };
if (gone) base.files = withoutSide(base.files, 'data');
const changes = driftOf(base, now, (f, k) => labels[`${f}|${k}`] ?? k);
log(`${Object.keys(data.files).length} old-line workflows, ${Object.keys(web.files).length} producer templates · baseline ${base.at ?? '—'} · ${changes.length} files drifted`);
for (const c of changes) {
  const detail = c.kind === 'steps' ? [c.added.length && `new: ${c.added.join(', ')}`, c.changed.length && `changed: ${c.changed.join(', ')}`, c.removed.length && `removed ${c.removed.length}`].filter(Boolean).join(' · ') : c.kind;
  log(`  ${c.file}: ${detail}`);
  console.log(`::error title=drift ${c.file}::${detail.slice(0, 900)}`);
}
if (!a['no-status']) {
  const r2 = await import('../lib/r2.mjs');
  const { MUTABLE } = await import('../lib/cachePolicy.mjs');
  const status = { schema: 1, kind: 'drift', checkedAt: new Date().toISOString(), ok: changes.length === 0, baselineAt: base.at ?? null, ...(gone ? { warn: [gone] } : {}), dataSha, webSha: a['web-sha'] ?? null, files: Object.keys(now.files).length, changes };
  await r2.put('_status/drift.json', JSON.stringify(status, null, 1) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
}
process.exit(changes.length ? 1 : 0);
