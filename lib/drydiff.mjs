// Difference of two dry runs of one product (bin/dry-diff.mjs).
import { globRe } from './cachePolicy.mjs';
import { DEFAULT_IGNORE, strip, firstDiff, isDoc, parseDoc } from './docdiff.mjs';

// How long a run took and when it wrote: differs between any two runs.
const CLOCK = ['ms', 'durationMs', 'writtenAt'];

/**
 * Run directories named after the minute of the run (`compareRunPairs` {dir, re}, as in bin/compare.mjs): the ones only run B
 * wrote, by rank onto those only run A wrote. → { path of B: path of A }
 */
export function pairRuns(pathsA, pathsB, specs) {
  const map = {};
  for (const { dir, re } of [specs ?? []].flat()) {
    const depth = dir.split('/').length, dre = globRe(dir), runRe = new RegExp(re);
    const runs = (paths) => {
      const by = {};
      for (const p of paths) { const s = p.split('/'); const d = s.slice(0, depth).join('/'); if (dre.test(d) && runRe.test(s[depth] ?? '')) (by[d] ??= new Set()).add(s[depth]); }
      return by;
    };
    const ra = runs(pathsA), rb = runs(pathsB);
    for (const d of Object.keys(rb)) {
      const onlyB = [...rb[d]].filter((x) => !ra[d]?.has(x)).sort().reverse(), onlyA = [...(ra[d] ?? [])].filter((x) => !rb[d].has(x)).sort().reverse();
      onlyB.forEach((r, i) => { if (onlyA[i]) for (const p of pathsB) if (p.startsWith(`${d}/${r}/`) || p === `${d}/${r}`) map[p] = `${d}/${onlyA[i]}${p.slice(d.length + 1 + r.length)}`; });
    }
  }
  return map;
}

/** a, b: { base: {path: entry}, files: {path: entry} }; bytesX(path) → Buffer | null of a file that run changed. */
export function diffRuns(a, b, { product = {}, bytesA, bytesB }) {
  const changed = (x) => new Set(Object.keys(x.files).filter((f) => x.base[f]?.[0] !== x.files[f][0]));
  const ca = changed(a);
  const toA = pairRuns([...ca], [...changed(b)], product.compareRunPairs);
  const toB = Object.fromEntries(Object.entries(toA).map(([x, y]) => [y, x]));
  const cb = new Set([...changed(b)].map((f) => toA[f] ?? f));
  const ignore = new Set([...(product.compareIgnore ?? []), ...DEFAULT_IGNORE, ...CLOCK]);
  const r = { checked: 0, equal: 0, clock: 0, differ: [], onlyA: [], onlyB: [] };
  for (const f of [...new Set([...ca, ...cb])].sort()) {
    r.checked++;
    const x = a.files[f], y = b.files[toB[f] ?? f];
    if (!x) { r.onlyB.push(f); continue; }
    if (!y) { r.onlyA.push(f); continue; }
    if (x[0] === y[0]) { r.equal++; continue; }
    const ba = bytesA(f), bb = bytesB(toB[f] ?? f);
    if (!ba || !bb) { r.differ.push(`${f} — changed by run ${ba ? 'A' : 'B'} only`); continue; }
    if (!isDoc(f)) { r.differ.push(`${f} — bytes differ (${x[1]}/${y[1]})`); continue; }
    let da, db;
    try { da = parseDoc(ba, f); db = parseDoc(bb, f); } catch { r.differ.push(`${f} — not JSON, bytes differ`); continue; }
    const un = !!product.compareUnordered;
    const d = firstDiff(strip(da, ignore, un), strip(db, ignore, un));
    if (d) r.differ.push(`${f} — ${d}`); else r.clock++;
  }
  const keys = new Set([...Object.keys(a.base), ...Object.keys(b.base)]);
  r.baseDiff = [...keys].filter((f) => a.base[f]?.[0] !== b.base[f]?.[0]).length;
  r.sameBase = r.baseDiff === 0;
  return r;
}
