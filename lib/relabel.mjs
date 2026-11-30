// INCA relabel detection for `compare` (products/radar.json `compareRelabel`). A nowcast slot S that carries the PREVIOUS
// run (S − stepMin) under its own stamp has the previous run's frames at the same leads (the grid endpoint lags
// /metadata, deviations.md radar row). Proof by git blob sha, no download:
//   - own line: every frame of S that S − step also has is equal there, or
//   - other line: every frame of S that the OTHER line's S − step has is equal there. This catches chains: when the old
//     line relabelled S − step as well, its own S − step holds the run S − 2·step, but the R2 slot S − step holds the
//     correct run S − step (30.11.: old 21:15 = run 21:00, old 21:30 = run 21:15, R2 correct at both).
// A proof needs at least MIN_COMMON common frames and at least two different shas among them: dry frames are all the
// same image and prove nothing. All frames of the slot are used, not the first few (30.11.: f030–f075 were all dry).
export const MIN_COMMON = 4;

const FRAME = /\/f\d{3}\.png$/;

export const prevSlot = (st, stepMin) => new Date(Date.UTC(+st.slice(0, 4), +st.slice(4, 6) - 1, +st.slice(6, 8), +st.slice(9, 11), +st.slice(11, 13)) - stepMin * 60_000)
  .toISOString().replace(/[-:]/g, '').slice(0, 13);

/** frames of slot `st` under `dir`: Map frame name (f030.png) → sha */
function framesOf(side, dir, st) {
  const pre = `${dir}/${st}/`;
  const out = new Map();
  for (const k of side.keys) if (k.startsWith(pre) && FRAME.test(k)) { const s = side.sha(k); if (s) out.set(k.slice(pre.length), s); }
  return out;
}

/** true when the frames of `a` equal the frames of `b` wherever both have one (with enough distinct evidence) */
function carries(a, b) {
  const common = [...a.keys()].filter((f) => b.has(f));
  if (common.length < MIN_COMMON) return false;
  if (new Set(common.map((f) => a.get(f))).size < 2) return false;
  return common.every((f) => a.get(f) === b.get(f));
}

/**
 * @param {{dir: string, stepMin: number}} rl
 * @param {{keys: string[], sha: (k: string) => string|undefined}} old  old-line tree (git blob shas)
 * @param {{keys: string[], sha: (k: string) => string|undefined}} r2   R2 manifest (git blob shas, files[k][3])
 * @returns {(st: string) => null | {via: 'own'|'r2'}} non-null when the OLD line relabelled slot `st` and R2 did not;
 *   `via` names whose previous slot proved it ('own' = the old line's, 'r2' = R2's — a chain).
 */
export function relabelJudge(rl, old, r2) {
  const sides = { old, r2 };
  const memoF = new Map(), memoR = new Map();
  const frames = (name, st) => { const k = `${name}|${st}`; if (!memoF.has(k)) memoF.set(k, framesOf(sides[name], rl.dir, st)); return memoF.get(k); };
  // how `name` came to carry the previous run in slot st: 'own' | other side's name | null
  const relabelled = (name, st) => {
    const k = `${name}|${st}`;
    if (memoR.has(k)) return memoR.get(k);
    const other = name === 'old' ? 'r2' : 'old';
    const p = prevSlot(st, rl.stepMin);
    const cur = frames(name, st);
    const r = carries(cur, frames(name, p)) ? 'own' : carries(cur, frames(other, p)) ? other : null;
    memoR.set(k, r);
    return r;
  };
  return (st) => {
    const o = relabelled('old', st);
    if (!o || relabelled('r2', st)) return null;
    return { via: o };
  };
}
