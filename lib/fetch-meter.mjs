// Preload (NODE_OPTIONS=--import=<this file>): counts every fetch per host in METER_LOG (one line per request,
// appended — child processes inherit NODE_OPTIONS and append to the same file) and guards GeoSphere:
//   · after a 429 no request leaves until Retry-After (default 120 s) has passed;
//   · at most GEOSPHERE_MAX_PER_H requests per rolling hour from this process.
// A guarded request gets a synthetic 429 without touching the network; the producers already treat 429 as
// "try again later". Nothing else about the request changes. Lines: `<iso> <host> <method> <status>`.
import { appendFileSync } from 'node:fs';

const LOG = process.env.METER_LOG;
const GUARDED = /(^|\.)geosphere\.at$/;
const MAX_PER_H = Number(process.env.GEOSPHERE_MAX_PER_H || 0);
const sent = [];            // timestamps of guarded requests (this process)
let coolUntil = 0;
const realFetch = globalThis.fetch;

function note(host, method, status) {
  if (!LOG) return;
  try { appendFileSync(LOG, `${new Date().toISOString()} ${host} ${method} ${status}\n`); } catch { /* metering never breaks a producer */ }
}

globalThis.fetch = async function meteredFetch(input, init = {}) {
  let url;
  try { url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url); } catch { return realFetch(input, init); }
  const method = (init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase();
  const host = url.host;
  if (GUARDED.test(url.hostname)) {
    const now = Date.now();
    while (sent.length && sent[0] < now - 3_600_000) sent.shift();
    if (now < coolUntil || (MAX_PER_H > 0 && sent.length >= MAX_PER_H)) {
      note(host, method, 'held');
      return new Response(null, { status: 429, statusText: 'held by fetch-meter' });
    }
    sent.push(now);
  }
  let res;
  try { res = await realFetch(input, init); } catch (e) { note(host, method, 'error'); throw e; }
  note(host, method, res.status);
  if (res.status === 429 && GUARDED.test(url.hostname)) {
    const ra = Number(res.headers.get('retry-after'));
    coolUntil = Date.now() + (Number.isFinite(ra) && ra > 0 ? ra * 1000 : 120_000);
  }
  return res;
};
