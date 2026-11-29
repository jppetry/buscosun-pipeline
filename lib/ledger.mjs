// Ledgers in the bucket: `_pipeline/ledger/<name>.json` (S3 GET/PUT only, never the CDN; no-store).
// They keep what a later `compare` can no longer read from the products themselves, because the producers prune it:
//   point        per point run and tier (t1/t2/t3) the source holdings of both lines (`tiers[].net` files/absent and
//                `dropped`), per stations-s run its source/run/station count — point keeps t1 9 h, t2/t3 24 h, the
//                documents computed from them (glacier melt) 72 h (bin/point-ledger.mjs, hourly)
//   glacier-melt per melt run the HTTP cross-reads of the R2 job and whether the old line held the same bytes at run
//                time (bin/input-check.mjs)
// Documents: { schema: 1, name, updated, runs: { "<run>": { ... } } }.
import * as r2 from './r2.mjs';

export const ledgerKey = (name, keyPrefix = '') => `${keyPrefix}_pipeline/ledger/${name}.json`;

export async function loadLedger(name, keyPrefix = '') {
  const o = await r2.get(ledgerKey(name, keyPrefix));
  if (!o) return { doc: { schema: 1, name, updated: null, runs: {} }, etag: null };
  const doc = JSON.parse(o.body.toString('utf8'));
  if (doc.schema !== 1 || doc.name !== name || typeof doc.runs !== 'object') throw new Error(`ledger ${name}: unreadable`);
  return { doc, etag: o.etag };
}

export async function saveLedger(doc, { keyPrefix = '', etag = null } = {}) {
  doc.updated = new Date().toISOString();
  const cond = etag ? { ifMatch: etag } : { ifNoneMatch: '*' };
  return r2.put(ledgerKey(doc.name, keyPrefix), JSON.stringify(doc) + '\n', { contentType: 'application/json', cacheControl: 'no-store', ...cond });
}

/** Run id `yyyymmddhh` → ms (UTC). */
export const runMs = (run) => Date.UTC(+run.slice(0, 4), +run.slice(4, 6) - 1, +run.slice(6, 8), +run.slice(8, 10));

/** Drop runs older than `keepMs` (by run id). Returns the number removed. */
export function prune(doc, keepMs, now = Date.now()) {
  let n = 0;
  for (const run of Object.keys(doc.runs)) if (/^\d{10}$/.test(run) && now - runMs(run) > keepMs) { delete doc.runs[run]; n++; }
  return n;
}

/**
 * Source holdings of one tier of a point `run.json`: `{ net: { src: [files, absent] }, dropped: [src] }` with sorted keys,
 * or null if the document has no such tier. The same signature the producer's run document states for that tier.
 */
export function tierSig(runDoc, tier) {
  const t = (runDoc?.tiers ?? []).find((x) => x.id === tier);
  if (!t) return null;
  const net = Object.fromEntries(Object.entries(t.net ?? {}).map(([s, v]) => [s, [v?.files ?? null, v?.absent ?? null]]).sort(([a], [b]) => (a < b ? -1 : 1)));
  const dropped = (t.dropped ?? []).map((d) => (typeof d === 'string' ? d : d?.id ?? d?.source ?? JSON.stringify(d))).sort();
  return { net, dropped };
}

/** Holdings of a stations(-s) run document (one source, MOSMIX): what it was built from. */
export function stationsSig(doc) {
  if (!doc || typeof doc !== 'object') return null;
  return { source: doc.source ?? null, run: doc.run ?? null, stationCount: doc.stationCount ?? null, parameters: doc.parameters ?? null };
}

const canon = (x) => JSON.stringify(x);

/**
 * Compare the holdings of the two lines for one tier.
 *   'same' · 'r2-more' (R2 had every file the old line had, and more — later at the source) · 'r2-lost' (R2 fewer files
 *   for some source, or dropped a source the old line kept) · 'old-only' / 'r2-only' (one side not seen)
 * `lost` names the sources R2 lost: `src old→r2` (files) or `src dropped`.
 */
export function holdingsVerdict(oldSig, r2Sig) {
  if (!oldSig && !r2Sig) return { verdict: 'none', lost: [], more: [] };
  if (!r2Sig) return { verdict: 'old-only', lost: [], more: [] };
  if (!oldSig) return { verdict: 'r2-only', lost: [], more: [] };
  if (canon(oldSig) === canon(r2Sig)) return { verdict: 'same', lost: [], more: [] };
  const lost = [], more = [];
  if (oldSig.net) {
    for (const s of new Set([...Object.keys(oldSig.net), ...Object.keys(r2Sig.net ?? {})])) {
      const o = oldSig.net[s]?.[0] ?? 0, n = r2Sig.net?.[s]?.[0] ?? 0;
      if (n < o) lost.push(`${s} ${o}→${n} files`); else if (n > o) more.push(`${s} ${o}→${n} files`);
    }
    for (const s of r2Sig.dropped ?? []) if (!(oldSig.dropped ?? []).includes(s)) lost.push(`${s} dropped`);
    for (const s of oldSig.dropped ?? []) if (!(r2Sig.dropped ?? []).includes(s)) more.push(`${s} kept (old line dropped it)`);
  } else {
    const o = oldSig.stationCount ?? 0, n = r2Sig.stationCount ?? 0;
    if (n < o) lost.push(`stations ${o}→${n}`); else if (n > o) more.push(`stations ${o}→${n}`);
    if (oldSig.run !== r2Sig.run) (n >= o ? more : lost).push(`source run ${oldSig.run}→${r2Sig.run}`);
  }
  return { verdict: lost.length ? 'r2-lost' : 'r2-more', lost, more };
}

/** Verdict of one ledger entry: from both signatures, else from the recorded evidence. */
export function entryVerdict(e) {
  if (e?.old && e?.r2) return holdingsVerdict(e.old, e.r2);
  if (e?.recorded) return { verdict: e.recorded.verdict, lost: e.recorded.lost ?? [], more: e.recorded.more ?? [], evidence: e.recorded.evidence };
  return holdingsVerdict(e?.old ?? null, e?.r2 ?? null);
}
