// JSON documents compared by structure and values, without clock fields (bin/compare.mjs, bin/dry-diff.mjs).
import { gunzipSync } from 'node:zlib';

export const DEFAULT_IGNORE = ['updatedAt', 'builtAt', 'generated', 'generatedAt', 'issuedAt', 'checkedAt', 'job', 'commit'];

export function strip(v, ignore, unordered = false) {
  // unordered: lists compared as multisets (producers that work items in parallel append in completion order)
  if (Array.isArray(v)) { const a = v.map((x) => strip(x, ignore, unordered)); return unordered ? a.map((x) => JSON.stringify(x)).sort().map((x) => JSON.parse(x)) : a; }
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().filter((k) => !ignore.has(k)).map((k) => [k, strip(v[k], ignore, unordered)]));
  return v;
}
export function firstDiff(a, b, path = '') {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = firstDiff(a[k], b[k], `${path}.${k}`); if (d) return d; }
  }
  return `${path || '.'}: ${JSON.stringify(a)?.slice(0, 60)} vs ${JSON.stringify(b)?.slice(0, 60)}`;
}
// JSON documents, also gzipped and JSON Lines (road-vs forcing/state/shadow): compared by structure and values.
export const isDoc = (p) => /\.jsonl?(\.gz)?$/.test(p);
export function parseDoc(buf, p) {
  const text = (p.endsWith('.gz') ? gunzipSync(buf) : buf).toString('utf8');
  return /\.jsonl(\.gz)?$/.test(p) ? text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : JSON.parse(text);
}
