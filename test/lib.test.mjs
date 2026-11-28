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
  const d = diff(prev, next);
  assert.deepEqual(d.changed.sort(), ['b', 'y']);
  assert.deepEqual(d.gone, ['c']);
  assert.deepEqual(d.toDelete, ['x']);
});
