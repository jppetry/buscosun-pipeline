// Difference of two dry runs of one product (bin/dry-diff.mjs).
import { DEFAULT_IGNORE, strip, firstDiff, isDoc, parseDoc } from './docdiff.mjs';

/** a, b: { base: {path: entry}, files: {path: entry} }; bytesX(path) → Buffer | null of a file that run changed. */
export function diffRuns(a, b, { product = {}, bytesA, bytesB }) {
  const changed = (x) => new Set(Object.keys(x.files).filter((f) => x.base[f]?.[0] !== x.files[f][0]));
  const ca = changed(a), cb = changed(b);
  const ignore = new Set([...(product.compareIgnore ?? []), ...DEFAULT_IGNORE]);
  const r = { checked: 0, equal: 0, clock: 0, differ: [], onlyA: [], onlyB: [] };
  for (const f of [...new Set([...ca, ...cb])].sort()) {
    r.checked++;
    const x = a.files[f], y = b.files[f];
    if (!x) { r.onlyB.push(f); continue; }
    if (!y) { r.onlyA.push(f); continue; }
    if (x[0] === y[0]) { r.equal++; continue; }
    const ba = bytesA(f), bb = bytesB(f);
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
