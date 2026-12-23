import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectedNet, holdingsGaps, gateTier } from '../lib/holdings.mjs';
import { judgePoint, TIER_STALE_H } from '../lib/pointwatch.mjs';
import { readFileSync } from 'node:fs';

// Real holdings of t1 (ledger, 22./23.12.): run 2026122300 was built twice — whole at 01:41, hollow at 04:41 (DWD and
// GeoSphere unreachable from that runner: 138 of 141 DWD requests failed) and the hollow one replaced the whole one.
const sig = (o, dropped = []) => ({ net: Object.fromEntries(Object.entries(o).map(([s, n]) => [s, [n, 0]])), dropped });
const WHOLE = { icon_d2: 1789, icon_d2_eps: 1042, icon_eu: 887, icon_ch1_eps: 307, ifs_hres: 53, aifs_single: 29, claef: 33, claef_eps: 57 };
const HOLLOW = { icon_d2: 0, icon_d2_eps: 0, icon_eu: 0, icon_ch1_eps: 307, ifs_hres: 53, aifs_single: 26 };
const runs = { 2026122212: { t1: { r2: sig(WHOLE) } }, 2026122215: { t1: { r2: sig({ ...WHOLE, claef: 2 }) } }, 2026122218: { t1: { r2: sig(WHOLE) } }, 2026122221: { t1: { r2: sig({ ...WHOLE, claef: 1 }) } }, 2026122300: { t1: { r2: sig(WHOLE) } } };
const ref = expectedNet(runs, 't1');
const now = Date.parse('2026-12-23T05:10:00Z');

test('expected holdings: median per source, own run left out, null below 3 runs', () => {
  assert.equal(ref.icon_d2, 1789);
  assert.equal(expectedNet({ ...runs, 2026122303: { t1: { r2: sig(HOLLOW) } } }, 't1').icon_d2, 1789);
  assert.equal(expectedNet({ a: runs[2026122212], b: runs[2026122215] }, 't1'), null);
  assert.equal(expectedNet({ ...runs }, 't1', { exclude: '2026122300' }).icon_d2, 1789);
});

test('gaps: a source below half of the usual count, absent sources too; claef is flaky, not red', () => {
  assert.deepEqual(holdingsGaps(sig(WHOLE), ref), []);
  const g = holdingsGaps(sig(HOLLOW), ref);
  assert.deepEqual(g.filter((x) => !x.flaky).map((x) => x.source).sort(), ['icon_d2', 'icon_d2_eps', 'icon_eu']);
  assert.ok(g.some((x) => x.source === 'claef_eps' && x.flaky && x.files === 0));
  assert.deepEqual(holdingsGaps(sig({ ...WHOLE, ifs_hres: 0 }), ref).map((x) => x.source), ['ifs_hres']);
});

test('gate: the 23.12. case is refused, also against a live run of the same id', () => {
  const v = gateTier({ tier: 't1', run: '2026122300', sig: sig(HOLLOW), ref, live: { run: '2026122300', runAt: '2026-12-23T00:00:00Z' }, now });
  assert.equal(v.ok, false); assert.match(v.why, /icon_d2 0 of 1789/);
});

test('gate: whole builds, a lost IFS or C-LAEF, and a missing reference pass', () => {
  const live = { run: '2026122300', runAt: '2026-12-23T00:00:00Z' };
  const run = '2026122303';
  for (const s of [WHOLE, { ...WHOLE, ifs_hres: 0 }, { ...WHOLE, claef: 1, claef_eps: 0 }]) assert.equal(gateTier({ tier: 't1', run, sig: sig(s), ref, live, now }).ok, true);
  assert.equal(gateTier({ tier: 't1', run, sig: sig(HOLLOW), ref: null, live, now }).ok, true);
});

test('gate: a long source outage — newer hollow run passes once the live one is too old, the same run never', () => {
  const late = Date.parse('2026-12-23T13:00:00Z');
  const live = { run: '2026122300', runAt: '2026-12-23T00:00:00Z' };
  assert.equal(gateTier({ tier: 't1', run: '2026122312', sig: sig(HOLLOW), ref, live, now: late }).ok, true);
  assert.equal(gateTier({ tier: 't1', run: '2026122300', sig: sig(HOLLOW), ref, live, now: late }).ok, false);
});

test('point-watch without the old line: a tier standing still turns red by its own age', () => {
  const idx = (h) => ({ publishedAt: '2026-12-23T07:15:00Z', latestByTier: { t1: { run: '2026122300', runAt: '2026-12-23T00:00:00Z' }, t2: { run: '2026122300', runAt: '2026-12-23T00:00:00Z' } }, h });
  assert.ok(judgePoint({ now: Date.parse('2026-12-23T04:50:00Z'), r2: { ...idx(), publishedAt: '2026-12-23T04:45:00Z' }, old: null }).ok);
  const v = judgePoint({ now: Date.parse('2026-12-23T07:25:00Z'), r2: idx(), old: null });
  assert.equal(v.ok, false); assert.match(v.red.join(), /old tier: t1/); assert.doesNotMatch(v.red.join(), /t2/);
  assert.ok(TIER_STALE_H.t3 > 24);
});

test('point.yml: the gate stands between cube and publish in t1, t2 and t3', () => {
  const y = readFileSync(new URL('../.github/workflows/point.yml', import.meta.url), 'utf8');
  for (const t of ['t1', 't2', 't3']) {
    const cube = y.indexOf(`--tiers=${t} `), gate = y.indexOf(`point-gate.mjs --tier ${t}`), pub = y.indexOf(`--label publish-${t}`);
    assert.ok(cube > 0 && gate > cube && pub > gate, t);
  }
});
