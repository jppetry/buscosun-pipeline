// What a point tier usually holds — measured against the R2 line's own last runs (ledger, 120 h), not against the old line.
// 23.12.: from one runner opendata.dwd.de and GeoSphere were unreachable (138 of 141 DWD requests failed). The producer
// skips a source whose run search fails, so t1 was built from ICON-CH1, IFS and AIFS alone, the job was green and the
// hollow cube replaced the whole one of the same run id (2026122300) for three hours.
// Used by bin/point-gate.mjs (before the publish) and bin/point-ledger.mjs (red afterwards).

/** A source counts as missing below this share of its usual file count. Set: healthy runs stay above 0.55 (aifs_single). */
export const MIN_SHARE = 0.5;
/** Runs needed for a reference. */
export const MIN_RUNS = 3;
/** GeoSphere drops out in about 4 of 10 t1 runs on both lines (slow API, 45 s budget in the producer): named, never red. */
export const FLAKY = new Set(['claef', 'claef_eps']);
/** The sources a tier must not be published without. */
export const CORE = { t1: ['icon_d2'], t2: ['icon_eu', 'icon_global'], t3: ['icon_global', 'ifs_hres'] };
/** Live run older than this (h): a newer run is published even without a core source (long outage). = retention; t3 has 12 h crons. */
export const GATE_LIVE_MAX_H = { t1: 9, t2: 24, t3: 36 };

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor((s.length - 1) / 2)]; };

/** Median files per source over the ledger's runs of one tier (R2 side), a run without the source counts 0; null = no reference. */
export function expectedNet(runs, tier, { exclude = null } = {}) {
  const sigs = Object.entries(runs ?? {}).filter(([r, x]) => r !== exclude && x?.[tier]?.r2?.net).map(([, x]) => x[tier].r2.net);
  if (sigs.length < MIN_RUNS) return null;
  const out = {};
  for (const s of new Set(sigs.flatMap((n) => Object.keys(n)))) out[s] = median(sigs.map((n) => n[s]?.[0] ?? 0));
  return out;
}

/** Sources of `sig` below MIN_SHARE of `ref`: [{ source, files, expected, flaky }]. */
export function holdingsGaps(sig, ref) {
  if (!sig?.net || !ref) return [];
  return Object.entries(ref).filter(([s, n]) => n > 0 && (sig.net[s]?.[0] ?? 0) < n * MIN_SHARE)
    .map(([source, expected]) => ({ source, files: sig.net[source]?.[0] ?? 0, expected, flaky: FLAKY.has(source) }));
}

export const gapText = (g) => `${g.source} ${g.files} of ${g.expected} files`;

/**
 * May this freshly built tier be published?
 * @param {{tier: string, run: string, sig: object, ref: object|null, live: {run: string, runAt: string}|null, now: number}} p
 */
export function gateTier({ tier, run, sig, ref, live, now }) {
  if (!sig || !ref) return { ok: true, gaps: [], why: 'no reference — not checked' };
  const gaps = holdingsGaps(sig, ref);
  const core = gaps.filter((g) => (CORE[tier] ?? []).includes(g.source));
  if (!core.length) return { ok: true, gaps, why: null };
  const why = core.map(gapText).join(', ');
  const liveH = live?.runAt ? (now - Date.parse(live.runAt)) / 3.6e6 : Infinity;
  if (live?.run !== run && liveH > (GATE_LIVE_MAX_H[tier] ?? 24)) return { ok: true, gaps, why: `${why} — published all the same, the live run ${live?.run ?? '—'} is too old` };
  return { ok: false, gaps, why };
}
