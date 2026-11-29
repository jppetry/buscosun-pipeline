import { test } from 'node:test';
import assert from 'node:assert/strict';
import { policyFor, globRe, contentType, MUTABLE, IMMUTABLE } from '../lib/cachePolicy.mjs';
import { diff } from '../lib/manifest.mjs';

test('cache policy: pointers always mutable, declared globs immutable, default mutable', () => {
  const pol = policyFor({ immutable: ['point/20*/t*/*.bin', 'point/20*/run.json', 'glacier/v1/static/*/**'] });
  assert.equal(pol('point/2026112806/t1/00_00.bin').cacheControl, IMMUTABLE);
  assert.equal(pol('point/2026112806/run.json').cacheControl, MUTABLE); // run.json changes in place (inventory §6)
  assert.equal(pol('point/index.json').cacheControl, MUTABLE);
  assert.equal(pol('glacier/v1/static/20261120-1/a/b.json').cacheControl, IMMUTABLE);
  assert.equal(pol('citytemp/v1/latest.json').cacheControl, MUTABLE);
  assert.equal(pol('citytemp/v1/static/geo.json').cacheControl, MUTABLE);
  assert.equal(pol('road/vs/v1/state.json.gz').contentType, 'application/gzip');
});

test('content type: unknown extension throws', () => {
  assert.equal(contentType('a/b.PNG'), 'image/png');
  assert.throws(() => contentType('a/b.exe'));
});

test('glob', () => {
  assert.ok(globRe('a/**').test('a/b/c'));
  assert.ok(!globRe('a/*').test('a/b/c'));
});

test('diff: hash skip, gone → pending, previous pending deleted unless back', () => {
  const prev = { files: { a: ['1', 1], b: ['2', 1], c: ['3', 1] }, pendingDelete: ['x', 'y'] };
  const next = { a: ['1', 1], b: ['9', 1], y: ['5', 1] };
  const d = diff(prev, next, { now: 1000 });
  assert.deepEqual(d.changed.sort(), ['b', 'y']);
  assert.deepEqual(d.due, ['x']);
  assert.deepEqual(d.pending, [['c', new Date(1000).toISOString()]]);
});

test('diff: semantic hash keeps timestamp-only changes', () => {
  const prev = { files: { s: ['old', 10, 'sem1'], t: ['o', 1, 'semA'] } };
  const next = { s: ['new', 11, 'sem1'], t: ['n', 1, 'semB'] };
  const d = diff(prev, next);
  assert.deepEqual(d.kept, ['s']);
  assert.deepEqual(d.changed, ['t']);
});

test('diff: time slack holds deletes until it has passed', () => {
  const t = Date.parse('2026-11-28T10:00:00Z');
  const prev = { files: {}, pendingDelete: [['old', '2026-11-28T09:56:00Z'], ['older', '2026-11-28T09:54:00Z']] };
  const d = diff(prev, {}, { slackMs: 300_000, now: t });
  assert.deepEqual(d.due, ['older']);
  assert.deepEqual(d.pending, [['old', '2026-11-28T09:56:00.000Z']]);
});

import { tierSig, holdingsVerdict, entryVerdict, prune } from '../lib/ledger.mjs';
import { stepsOf, driftOf } from '../lib/drift.mjs';

test('ledger: tier holdings and verdicts (R2 lost / more / same)', () => {
  const doc = (claef, d2, dropped = []) => ({ tiers: [{ id: 't1', net: { claef: { files: claef, absent: 0 }, icon_d2: { files: d2, absent: 0 } }, dropped }] });
  assert.equal(tierSig(doc(33, 100), 't2'), null);
  assert.equal(holdingsVerdict(tierSig(doc(33, 100), 't1'), tierSig(doc(33, 100), 't1')).verdict, 'same');
  const lost = holdingsVerdict(tierSig(doc(33, 100), 't1'), tierSig(doc(2, 100, [{ id: 'claef' }]), 't1'));
  assert.equal(lost.verdict, 'r2-lost');
  assert.deepEqual(lost.lost, ['claef 33→2 files', 'claef dropped']);
  assert.equal(holdingsVerdict(tierSig(doc(33, 100), 't1'), tierSig(doc(33, 160), 't1')).verdict, 'r2-more');
  assert.equal(holdingsVerdict(null, tierSig(doc(1, 1), 't1')).verdict, 'r2-only');
  assert.equal(entryVerdict({ recorded: { verdict: 'r2-lost', lost: ['x'] } }).verdict, 'r2-lost');
  const L = { runs: { 2026112800: {}, 2026112912: {} } };
  assert.equal(prune(L, 24 * 3.6e6, Date.UTC(2026, 10, 29, 20)), 1);
  assert.deepEqual(Object.keys(L.runs), ['2026112912']);
});

test('drift: steps by name, a new step and a changed step are found', () => {
  const wf = (extra = '', run = 'echo a') => `name: x\non:\n  push:\njobs:\n  stations:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - name: Run\n        run: ${run}\n${extra}`;
  const st = stepsOf(wf('      - name: Mountain\n        run: echo m\n'));
  assert.deepEqual(st.map((s) => s.key), ['stations/actions/checkout@v4', 'stations/Run', 'stations/Mountain']);
  const snap = (src) => ({ files: { f: { sha: src, steps: Object.fromEntries(stepsOf(src).map((s) => [s.key, s.text])) } } });
  const d = driftOf(snap(wf()), snap(wf('      - name: Mountain\n        run: echo m\n', 'echo b')));
  assert.deepEqual(d[0].added, ['stations/Mountain']);
  assert.deepEqual(d[0].changed, ['stations/Run']);
  assert.equal(driftOf(snap(wf()), snap(wf())).length, 0);
});
