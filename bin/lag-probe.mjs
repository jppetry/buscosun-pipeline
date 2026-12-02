#!/usr/bin/env node
// lag-probe [--minutes 40] — how fast a new radar slot is readable for the app on each line.
// For every RV slot in the window: poll the expected `radar/rv/composite_rv_<slot>.tar` every 5 s from 3 min after the
// slot on cdn.buscosun-data.com (R2 line) and jsDelivr @main (old line), until both answer 200 or 15 min have passed.
// Counts 403/404 answers of jsDelivr in that window. DWD Last-Modified comes from the `recent` rows of
// radar/status.json (no extra request to the DWD). Then TTFB of both CDNs for the same file (cold + 3 warm GETs).
// Result: `_status/lag.json` (newest 20 probe runs, read-modify-write).
import { parseArgs } from 'node:util';
import * as r2 from '../lib/r2.mjs';
import { MUTABLE } from '../lib/cachePolicy.mjs';
import { jsdelivrUrl, rawUrl, reachable, warnUnreachable } from '../lib/oldline.mjs';

const { values: a } = parseArgs({ options: { minutes: { type: 'string', default: '40' } } });
const END = Date.now() + Number(a.minutes) * 60_000;
const two = (n) => String(n).padStart(2, '0');
const fileOf = (ms) => { const d = new Date(ms); return `composite_rv_${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}_${two(d.getUTCHours())}${two(d.getUTCMinutes())}.tar`; };
const URLS = {
  r2: (f) => `https://cdn.buscosun-data.com/radar/rv/${f}`,
  jsdelivr: (f) => jsdelivrUrl('main', `radar/rv/${f}`),
};
// Without the old line only the R2 side is measured (a warning, never red).
const oldLine = reachable(['main']);
if (!oldLine.ok) { warnUnreachable('lag-probe', oldLine.why); delete URLS.jsdelivr; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`[lag] ${m}`);

async function probe(url, method = 'HEAD') {
  const t0 = performance.now();
  try {
    const res = await fetch(url, { method, headers: { 'accept-encoding': 'identity' }, signal: AbortSignal.timeout(20_000) });
    const ttfb = performance.now() - t0;
    if (method === 'GET') await res.arrayBuffer();
    return { status: res.status, ttfb, cf: res.headers.get('cf-cache-status') ?? res.headers.get('x-cache') ?? null };
  } catch (e) { return { status: 0, ttfb: performance.now() - t0, error: e.name }; }
}

async function slot(slotMs) {
  const f = fileOf(slotMs);
  const row = { file: f, slot: new Date(slotMs).toISOString(), readableAt: {}, jsdelivr4xx: 0, jsdelivrStatuses: {}, polls: 0 };
  while (Date.now() < slotMs + 180_000) await sleep(2_000);
  const stopAt = slotMs + 15 * 60_000;
  while (Date.now() < stopAt && Object.keys(row.readableAt).length < Object.keys(URLS).length) {
    row.polls++;
    await Promise.all(Object.entries(URLS).map(async ([line, u]) => {
      if (row.readableAt[line]) return;
      const r = await probe(u(f));
      if (r.status === 200) row.readableAt[line] = new Date().toISOString();
      else if (line === 'jsdelivr') { row.jsdelivrStatuses[r.status] = (row.jsdelivrStatuses[r.status] ?? 0) + 1; if (r.status === 403 || r.status === 404) row.jsdelivr4xx++; }
    }));
    await sleep(5_000);
  }
  // TTFB: first GET after readable (cold at the edge for R2, usually), then 3 warm GETs.
  row.ttfb = {};
  for (const [line, u] of Object.entries(URLS)) {
    if (!row.readableAt[line]) continue;
    const runs = [];
    for (let i = 0; i < 4; i++) runs.push(await probe(u(f), 'GET'));
    row.ttfb[line] = { cold: Math.round(runs[0].ttfb), warm: runs.slice(1).map((r) => Math.round(r.ttfb)), cache: runs.map((r) => r.cf) };
  }
  return row;
}

async function dwdTimes() {
  // R2 status via S3 (no CDN cache); old-line status via raw (its own recent rows) as a fallback.
  const out = {};
  const add = (doc) => { for (const r of doc?.recent ?? []) if (r.product === 'rv' && r.dwdAt && r.file) out[r.file] ??= r.dwdAt; };
  try { const o = await r2.get('radar/status.json'); add(o && JSON.parse(o.body)); } catch { /* ignore */ }
  try { const res = oldLine.ok && await fetch(rawUrl('main', 'radar/status.json')); if (res && res.ok) add(await res.json()); } catch { /* ignore */ }
  return out;
}

const rows = [];
const running = [];
let next = Math.ceil(Date.now() / 300_000) * 300_000 - 300_000;
while (next + 180_000 < END) {
  if (next + 15 * 60_000 > Date.now()) running.push(slot(next).then((r) => { rows.push(r); log(`${r.file}: r2 ${r.readableAt.r2?.slice(11, 19) ?? '—'} · jsDelivr ${r.readableAt.jsdelivr?.slice(11, 19) ?? '—'} · jsDelivr 403/404 ${r.jsdelivr4xx}`); }));
  next += 300_000;
}
await Promise.all(running);
const dwd = await dwdTimes();
for (const r of rows) {
  r.dwdAt = dwd[r.file] ?? null;
  for (const line of Object.keys(URLS)) r[`lag_${line}_s`] = r.dwdAt && r.readableAt[line] ? Math.round((Date.parse(r.readableAt[line]) - Date.parse(r.dwdAt)) / 1000) : null;
}
rows.sort((x, y) => (x.file < y.file ? -1 : 1));
const run = { at: new Date().toISOString(), job: process.env.GITHUB_RUN_ID ?? 'local', ...(oldLine.ok ? {} : { warn: ['alte Linie nicht erreichbar'] }), rows };
let doc = { schema: 1, kind: 'lag-probe', runs: [] };
try { const o = await r2.get('_status/lag.json'); if (o) doc = JSON.parse(o.body); } catch { /* new */ }
doc.runs = [run, ...doc.runs].slice(0, 20);
doc.updatedAt = run.at;
await r2.put('_status/lag.json', JSON.stringify(doc, null, 1) + '\n', { contentType: 'application/json', cacheControl: MUTABLE });
for (const r of rows) log(`${r.file}: DWD ${r.dwdAt?.slice(11, 19) ?? '?'} · lag r2 ${r.lag_r2_s ?? '—'} s, jsDelivr ${r.lag_jsdelivr_s ?? '—'} s · TTFB r2 ${r.ttfb.r2?.cold ?? '—'}/${r.ttfb.r2?.warm?.join(',') ?? '—'} ms, jsDelivr ${r.ttfb.jsdelivr?.cold ?? '—'}/${r.ttfb.jsdelivr?.warm?.join(',') ?? '—'} ms`);
