import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stampMs, judgeAge } from '../lib/health.mjs';

const now = Date.parse('2026-12-26T09:45:00Z');
const radar = (...paths) => ({ radar: { files: Object.fromEntries(paths.map((p) => [`radar/img/v1/${p}/meta.json`, ['x', 1]])) } });
const slotRules = [{ product: 'radar', re: /^radar\/img\/v1\/([^/]+)\/([^/]+)\//, h: 1.5 }];

test('health: every stamp form of the line gives its UTC time', () => {
  const t = Date.parse('2026-12-26T09:40:00Z');
  for (const s of ['2612260940', '20261226T0940', '20261226T094000', '2026-12-26T09:40:00.000Z', t]) assert.equal(stampMs(s), t, String(s));
  assert.equal(stampMs('2026122606'), Date.parse('2026-12-26T06:00:00Z'));
  for (const s of [undefined, null, '', 'latest']) assert.equal(stampMs(s), null);
});

test('health: a source that stands still is red, its fresh neighbours are not', () => {
  const v = judgeAge({ now, manifests: radar('rv/2612260930', 'rv/2612260940', 'lightning-mtg/20261013T0955'), docs: {}, slotRules, fieldRules: [] });
  assert.deepEqual(v.rows.map((r) => [r.what, r.ok]), [['radar lightning-mtg', false], ['radar rv', true]]);
  assert.match(v.red[0], /lightning-mtg: newest data 2026-10-13T09:55/);
});

test('health: a missing manifest, document or field is red, never silently skipped', () => {
  const v = judgeAge({ now, manifests: { radar: null }, docs: { a: null, b: {} }, slotRules, fieldRules: [{ path: 'a', fields: { x: 1 } }, { path: 'b', fields: { 'x.y': 1 } }] });
  assert.equal(v.red.length, 3);
});
