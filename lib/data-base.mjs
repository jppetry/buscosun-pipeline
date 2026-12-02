// Preload (NODE_OPTIONS=--import=<this file>, after lib/fetch-meter.mjs): cross-reads of the old line's data over HTTP
// go to R2 (design §5 `DATA_BASE`, E-R2-4) — without touching the producer. An old-line URL (raw.githubusercontent.com,
// cdn.jsdelivr.net, any ref; lib/oldline.mjs `oldLineUrl`) → `${DATA_R2_BASE}/<path>` (default https://cdn.buscosun-data.com)
// if <path> starts with a prefix from products/live.json `onR2`. The two branches of the old line share one key space on R2
// (their paths do not overlap, inventory §3). Each rewrite is logged to METER_LOG as `<iso> rewrite <prefix> -`.
//
// What R2 does not serve (a path outside live.json, the GitHub API, a listing):
//   OLD_LINE=0  hard error: the path goes to OLD_LINE_LOG, the process ends with exit 86 (producers swallow fetch errors, so
//               an exception alone would be a silent fallback). bin/publish.mjs refuses to publish after such an entry.
//   otherwise   passes through, logged as `<iso> oldline <path> -`.
import { readFileSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { oldLineOff, oldLineUrl, noteViolation } from './oldline.mjs';

const LIVE = JSON.parse(readFileSync(fileURLToPath(new URL('../products/live.json', import.meta.url)), 'utf8')).onR2;
const BASE = (process.env.DATA_R2_BASE || 'https://cdn.buscosun-data.com').replace(/\/+$/, '');
// INPUT_LOG=<file>: every rewritten GET that answered 2xx appends `<path>\t<old-line ref>\t<sha256>\t<bytes>` — the bytes
// this producer actually read from R2. bin/input-check.mjs holds them against the old line (glacier melt, E-R2-4).
const INPUT_LOG = process.env.INPUT_LOG;

export function rewrite(url) {
  const o = oldLineUrl(url);
  if (!o?.path) return null;
  const pre = LIVE.find((p) => (p.endsWith('/') ? o.path.startsWith(p) : o.path === p));
  return pre ? { url: `${BASE}/${o.path}`, prefix: pre, path: o.path, ref: o.ref } : null;
}

const meter = (line) => { if (process.env.METER_LOG) { try { appendFileSync(process.env.METER_LOG, `${new Date().toISOString()} ${line}\n`); } catch { /* metering never breaks a producer */ } } };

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
    meter('purge.jsdelivr.net blocked -');
    return new Response(JSON.stringify({ status: 'blocked by the R2 line (no purge of the old line)' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const r = href && rewrite(href);
  if (!r) {
    const o = href && oldLineUrl(href);
    if (!o) return inner(input, init);
    if (oldLineOff()) {
      noteViolation(href);
      meter('oldline blocked -');
      console.error(`[data-base] OLD_LINE=0: request to the old line, not served by R2 (products/live.json): ${href.split('?')[0]}`);
      process.exit(86);
    }
    meter(`oldline ${o.path ?? 'api'} -`);
    return inner(input, init);
  }
  meter(`rewrite ${r.prefix} -`);
  const res = await inner(typeof input === 'string' || input instanceof URL ? r.url : new Request(r.url, input), init);
  const method = (init?.method || (typeof input === 'object' && !(input instanceof URL) && input.method) || 'GET').toUpperCase();
  if (INPUT_LOG && method === 'GET' && res.ok) await noteInput(r, res);
  return res;
};
