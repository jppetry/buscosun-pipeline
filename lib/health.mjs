// Age rules of the R2 line (bin/health.mjs): how old the newest DATA of a product may be, not how old the file is — a
// producer can publish on time and still carry a source that stands still (radar/img/v1/lightning-mtg stood from 13.10. to
// 26.12.2026 while every job was green). Limits = the longest normal gap seen, with reserve; h = hours.

/** Data time in a path or field: 2612260940 (yyMMddHHmm), 2026122606 (yyyyMMddHH), 20261226T0940[00], ISO. ms or null. */
export function stampMs(v) {
  if (typeof v === 'number') return v;
  const s = String(v ?? '');
  if (/^\d{4}-\d\d-\d\dT/.test(s)) { const t = Date.parse(s); return Number.isNaN(t) ? null : t; }
  const d = s.replace(/\D/g, '');
  const p = d.length === 10 && !d.startsWith('20') ? `20${d}` : d;   // yyMMddHHmm; up to 2099 a yyyyMMddHH starts with 20
  if (p.length < 10) return null;
  const t = Date.UTC(+p.slice(0, 4), +p.slice(4, 6) - 1, +p.slice(6, 8), +p.slice(8, 10), +(p.slice(10, 12) || 0));
  return Number.isNaN(t) ? null : t;
}

/** Slots in paths: newest slot per group 1 (or for the whole rule when the pattern has only the slot). */
export const SLOT_RULES = [
  { product: 'radar', re: /^radar\/img\/v1\/([^/]+)\/([^/]+)\//, h: 1.5 },   // every image source, also new ones
  { product: 'build', re: /^runs\/(\d{10})\//, h: 9 },
  { product: 'ruc', re: /^ruc\/v1\/(\d{10})\//, h: 5 },
  { product: 'atmo', re: /^atmo\/v1\/(\d{10})\//, h: 15 },
  { product: 'road-fc', re: /^road\/fc\/v1\/(\d{10})\//, h: 4 },
  { product: 'road-vs', re: /^road\/vs\/v1\/(\d{10})\//, h: 10 },
];

/** Fields of the pointers and status files. */
export const FIELD_RULES = [
  { path: 'point/index.json', fields: { publishedAt: 3, 'latestByTier.t1.run': 11, 'latestByTier.t2.run': 20, 'latestByTier.t3.run': 36 } },
  { path: 'citytemp/v1/latest.json', fields: { issuedAt: 3 } },
  { path: 'precipsum/v1/latest.json', fields: { end: 5 } },
  { path: 'radiosonde/v1/index.json', fields: { updatedAt: 18, 'soundings.0.launch': 24 } },
  { path: 'obs/v1/latest.json', fields: { builtAt: 1 } },
  { path: 'obs/v1/status.json', fields: { 'sources.dwd10.newest': 3, 'sources.tawes.newest': 3, 'sources.smn.newest': 3, 'sources.smnp.newest': 3, 'sources.dwdDay.newest': 78, 'sources.nime.newest': 78 } },
  { path: 'obs/v1m/status.json', fields: { builtAt: 3 } },
  { path: 'road/v1/status.json', fields: { lastPublishedSlot: 2 } },
  { path: 'road/tr/v1/latest.json', fields: { at: 2, 'src.warning': 2, 'src.closure': 4, 'src.roadworks': 6 } },
  { path: 'road/tr/v1/now.json', fields: { slotMs: 3 } },
  { path: 'airport/v1/weather.json', fields: { at: 2, t0: 4, 'src.dwd': 2 } },
  { path: 'airport/v1/flights.json', fields: { at: 2, src: 3 } },
  { path: 'sky/v1/index.json', fields: { 'runs.0.runAt': 11 } },
  { path: 'fire/osm/v1/index.json', fields: { builtAt: 384, osmAt: 400 } },
  { path: 'sea/v1/status.json', fields: { 'field.lastPublishedRun': 26, 'wind.computedAt': 14, 'gauges.at': 4, 'dmi.builtAt': 6, 'wtemp.builtAt': 36, 'current.builtAt': 36, 'lakes.builtAt': 14, 'text.FQDL50.issuedAt': 36 } },
  { path: 'glacier/v1/status.json', fields: { 'lines.sat.at': 40, 'lines.feed.at': 30, 'lines.melt.at': 14, 'lines.snowpack.at': 14 } },
  { path: 'glacier/v1/stn/', manifest: 'glacier-stations', h: 3 },
  { path: 'glacier/v1/snow/', manifest: 'glacier-snow', h: 78 },
];

const at = (doc, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);

/**
 * `manifests` { product: manifest | null }, `docs` { path: parsed JSON | null } → { rows, red }.
 * A row: { what, newest (ISO | null), ageH, maxH, ok }. No readable time = red: a rule that finds nothing checks nothing.
 */
export function judgeAge({ now, manifests, docs, slotRules = SLOT_RULES, fieldRules = FIELD_RULES }) {
  const rows = [];
  const add = (what, ms, maxH) => {
    const ageH = ms == null ? null : (now - ms) / 36e5;
    rows.push({ what, newest: ms == null ? null : new Date(ms).toISOString(), ageH: ageH == null ? null : Math.round(ageH * 10) / 10, maxH, ok: ageH != null && ageH <= maxH });
  };
  for (const r of slotRules) {
    const newest = new Map();
    for (const p of Object.keys(manifests[r.product]?.files ?? {})) {
      const m = r.re.exec(p);
      if (!m) continue;
      const group = m.length > 2 ? m[1] : '', ms = stampMs(m[m.length - 1]);
      if (ms != null && ms > (newest.get(group) ?? -Infinity)) newest.set(group, ms);
    }
    if (!newest.size) add(r.product, null, r.h);
    for (const [g, ms] of [...newest].sort()) add(g ? `${r.product} ${g}` : r.product, ms, r.h);
  }
  for (const r of fieldRules) {
    if (r.manifest) add(r.manifest, stampMs(manifests[r.manifest]?.updated), r.h);
    else for (const [f, h] of Object.entries(r.fields)) add(`${r.path} ${f}`, stampMs(at(docs[r.path], f)), h);
  }
  return { rows, red: rows.filter((x) => !x.ok).map((x) => (x.newest ? `${x.what}: newest data ${x.newest}, ${x.ageH} h old (limit ${x.maxH} h)` : `${x.what}: no data time found`)) };
}
