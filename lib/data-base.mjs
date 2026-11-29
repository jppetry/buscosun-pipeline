// Preload (NODE_OPTIONS=--import=<this file>, after lib/fetch-meter.mjs): cross-reads of the old line's data over HTTP
// go to R2 once the product they read is live on R2 (design §5 `DATA_BASE`, E-R2-4) — without touching the producer.
//   https://raw.githubusercontent.com/jppetry/buscosun-data/<main|glacier|sha>/<path>
//   https://cdn.jsdelivr.net/gh/jppetry/buscosun-data@<ref>/<path>
// → `${DATA_R2_BASE}/<path>` (default https://cdn.buscosun-data.com) if <path> starts with a prefix from
// products/live.json `onR2`. Everything else is untouched. The two branches of the old line share one key space on R2
// (their paths do not overlap, inventory §3). Each rewrite is logged to METER_LOG as `<iso> rewrite <prefix> -`.
import { readFileSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const LIVE = (() => {
  try { return JSON.parse(readFileSync(fileURLToPath(new URL('../products/live.json', import.meta.url)), 'utf8')).onR2 ?? []; } catch { return []; }
})();
const BASE = (process.env.DATA_R2_BASE || 'https://cdn.buscosun-data.com').replace(/\/+$/, '');
const OFF = process.env.DATA_R2_OFF === '1';
const OLD = [
  /^https:\/\/raw\.githubusercontent\.com\/jppetry\/buscosun-data\/([^/]+)\/(.+)$/,
  /^https:\/\/cdn\.jsdelivr\.net\/gh\/jppetry\/buscosun-data@([^/]+)\/(.+)$/,
];
// INPUT_LOG=<file>: every rewritten GET that answered 2xx appends `<path>\t<old-line ref>\t<sha256>\t<bytes>` — the bytes
// this producer actually read from R2. bin/input-check.mjs holds them against the old line (glacier melt, E-R2-4).
const INPUT_LOG = process.env.INPUT_LOG;

export function rewrite(url) {
  if (OFF) return null;
  for (const re of OLD) {
    const m = re.exec(url);
    if (!m) continue;
    const path = m[2].split('?')[0];
    const pre = LIVE.find((p) => (p.endsWith('/') ? path.startsWith(p) : path === p));
    return pre ? { url: `${BASE}/${path}`, prefix: pre, path, ref: m[1] } : null;
  }
  return null;
}

async function noteInput(r, res) {
  try {
    const buf = Buffer.from(await res.clone().arrayBuffer());
    appendFileSync(INPUT_LOG, `${r.path}\t${r.ref}\t${createHash('sha256').update(buf).digest('hex')}\t${buf.length}\n`);
  } catch { /* recording never breaks a producer */ }
}

const inner = globalThis.fetch;
globalThis.fetch = async function dataBaseFetch(input, init) {
  let href;
  try { href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url; } catch { return inner(input, init); }
  // The R2 line never purges the old line's jsDelivr cache (design §5.3): a purge request gets a synthetic 200.
  if (href && /^https:\/\/purge\.jsdelivr\.net\//.test(href)) {
    if (process.env.METER_LOG) { try { appendFileSync(process.env.METER_LOG, `${new Date().toISOString()} purge.jsdelivr.net blocked -\n`); } catch { /* ignore */ } }
    return new Response(JSON.stringify({ status: 'blocked by the R2 line (no purge of the old line)' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const r = href && rewrite(href);
  if (!r) return inner(input, init);
  if (process.env.METER_LOG) { try { appendFileSync(process.env.METER_LOG, `${new Date().toISOString()} rewrite ${r.prefix} -\n`); } catch { /* never breaks a producer */ } }
  const res = await inner(typeof input === 'string' || input instanceof URL ? r.url : new Request(r.url, input), init);
  const method = (init?.method || (typeof input === 'object' && !(input instanceof URL) && input.method) || 'GET').toUpperCase();
  if (INPUT_LOG && method === 'GET' && res.ok) await noteInput(r, res);
  return res;
};
