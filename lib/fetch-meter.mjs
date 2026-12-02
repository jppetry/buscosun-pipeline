// Preload (NODE_OPTIONS=--import=<this file>): counts every fetch per host in METER_LOG (one line per request,
// appended — child processes inherit NODE_OPTIONS and append to the same file) and guards GeoSphere:
//   · after a 429 no request leaves until Retry-After (default 120 s) has passed;
//   · at most GEOSPHERE_MAX_PER_H requests per rolling hour from this process.
// and, for hosts named in RETRY_429_HOSTS (sea: DMI), asks a GET again after Retry-After when it was answered 429.
// For hosts named in RESUME_HOSTS (point: DWD) a large download whose connection breaks is continued with Range/If-Range
// from the byte it stopped at; the producer reads one uninterrupted body with the same bytes.
// A guarded request gets a synthetic 429 without touching the network; the producers already treat 429 as
// "try again later". Nothing else about the request changes. Lines: `<iso> <host> <method> <status>`.
import { appendFileSync } from 'node:fs';

const LOG = process.env.METER_LOG;
const GUARDED = /(^|\.)geosphere\.at$/;
const MAX_PER_H = Number(process.env.GEOSPHERE_MAX_PER_H || 0);
const sent = [];            // timestamps of guarded requests (this process)
let coolUntil = 0;
const INCA_WINDOW_MS = Number(process.env.GEOSPHERE_INCA_WINDOW_MIN || 0) * 60_000;
const INCA_META = /\/nowcast-v1-15min-1km\/metadata$/;
let incaRef = 0;            // newest INCA reftime seen by this process (ms)
const realFetch = globalThis.fetch;
const RETRY_HOSTS = process.env.RETRY_429_HOSTS ? new RegExp(process.env.RETRY_429_HOSTS) : null;
const RETRY_TRIES = Number(process.env.RETRY_429_TRIES || 3);
const RETRY_DEFAULT_MS = Number(process.env.RETRY_429_DEFAULT_SEC || 10) * 1000;
const RETRY_MAX_MS = Number(process.env.RETRY_429_MAX_SEC || 30) * 1000;

function retryAfterMs(h, attempt) {
  let ms = NaN;
  if (h != null && h !== '') {
    const s = Number(h);
    ms = Number.isFinite(s) ? s * 1000 : Date.parse(h) - Date.now();
  }
  if (!Number.isFinite(ms) || ms <= 0) ms = RETRY_DEFAULT_MS * attempt;
  return Math.min(ms, RETRY_MAX_MS);
}

// Resolves true after ms, false at once (or when it fires) if the signal has ended.
function pause(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const t = setTimeout(() => { signal?.removeEventListener?.('abort', stop); resolve(true); }, ms);
    function stop() { clearTimeout(t); resolve(false); }
    signal?.addEventListener?.('abort', stop, { once: true });
  });
}

function note(host, method, status) {
  if (!LOG) return;
  try { appendFileSync(LOG, `${new Date().toISOString()} ${host} ${method} ${status}\n`); } catch { /* metering never breaks a producer */ }
}

const RESUME_HOSTS = process.env.RESUME_HOSTS ? new RegExp(process.env.RESUME_HOSTS) : null;
const RESUME_MIN_BYTES = Number(process.env.RESUME_MIN_BYTES || 5_000_000);
const RESUME_TRIES = Number(process.env.RESUME_TRIES || 4);
const RESUME_PAUSE_MS = Number(process.env.RESUME_PAUSE_SEC || 5) * 1000;

// Wraps a 200 body so that a broken connection is continued where it stopped. Only with a strong ETag (If-Range: never
// bytes of another file version), a known length and no content-encoding. Any answer but the matching 206 (429/503 too:
// a throttling source is not asked again) gives the producer the original error.
function resumable(res, url, host, input, init) {
  const total = Number(res.headers.get('content-length'));
  const etag = res.headers.get('etag');
  const request = input instanceof Request ? input : null;
  const headers = new Headers(init.headers ?? request?.headers);
  if (res.status !== 200 || !res.body || !(total >= RESUME_MIN_BYTES) || !etag || etag.startsWith('W/')
    || res.headers.get('content-encoding') || res.headers.get('accept-ranges') !== 'bytes' || headers.has('range')) return res;
  headers.set('range', '');
  headers.set('if-range', etag);
  const signal = init.signal || request?.signal || null;
  let reader = res.body.getReader();
  let got = 0, tries = 0;
  const reopen = async () => {
    while (tries < RESUME_TRIES) {
      tries++;
      if (!(await pause(RESUME_PAUSE_MS * tries, signal))) return false;
      headers.set('range', `bytes=${got}-`);
      let next;
      try { next = await realFetch(url.href, { ...init, method: 'GET', headers, signal }); } catch { note(host, 'GET', 'error'); continue; }
      note(host, 'GET', `${next.status} resume`);
      if (next.status === 206 && next.headers.get('content-range') === `bytes ${got}-${total - 1}/${total}`) { reader = next.body.getReader(); return true; }
      await next.body?.cancel().catch(() => {});
      return false;
    }
    return false;
  };
  const body = new ReadableStream({
    async pull(ctl) {
      for (;;) {
        try {
          const { done, value } = await reader.read();
          if (done) { ctl.close(); return; }
          got += value.byteLength;
          ctl.enqueue(value);
          return;
        } catch (e) {
          if (signal?.aborted || !(await reopen())) { ctl.error(signal?.aborted ? signal.reason : e); return; }
        }
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  const out = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  Object.defineProperty(out, 'url', { value: res.url });
  return out;
}

globalThis.fetch = async function meteredFetch(input, init = {}) {
  let url;
  try { url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url); } catch { return realFetch(input, init); }
  const method = (init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase();
  const host = url.host;
  if (GUARDED.test(url.hostname)) {
    const now = Date.now();
    // INCA window (GEOSPHERE_INCA_WINDOW_MIN): a nowcast run R is published ≈ R+16…21 min, so the next one (R+15) not
    // before ≈ R+31. Metadata polls before R+window get a synthetic 429 (the mirror treats it as "try again at the next
    // check"); inside the window the mirror polls at its own INCA_CHECK_SEC. Same lag as polling all the time, far fewer calls.
    if (INCA_WINDOW_MS && INCA_META.test(url.pathname) && incaRef && now < incaRef + INCA_WINDOW_MS) {
      note(host, method, 'held');
      return new Response(null, { status: 429, statusText: 'held by fetch-meter (INCA window)' });
    }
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
  // RETRY_429_HOSTS (regex on the hostname, e.g. DMI): a GET answered 429 is asked again after Retry-After (seconds or
  // HTTP date; else RETRY_429_DEFAULT_SEC × attempt, capped at RETRY_429_MAX_SEC), up to RETRY_429_TRIES more times,
  // before the producer sees the answer. If the caller's signal ends during the wait, the last 429 goes back unchanged.
  if (RETRY_HOSTS && method === 'GET' && RETRY_HOSTS.test(url.hostname)) {
    const signal = init.signal || (typeof input === 'object' && input.signal) || null;
    for (let a = 1; res.status === 429 && a <= RETRY_TRIES; a++) {
      const waitMs = retryAfterMs(res.headers.get('retry-after'), a);
      // Buffer the 429 so it can still be read when the caller's signal ends during the wait.
      let body = null;
      try { body = await res.arrayBuffer(); } catch { /* empty body */ }
      res = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
      if (!(await pause(waitMs, signal))) break;
      let next;
      try { next = await realFetch(input, init); } catch (e) { note(host, method, 'error'); break; }
      note(host, method, `${next.status} retry`);
      res = next;
    }
  }
  if (INCA_WINDOW_MS && res.ok && INCA_META.test(url.pathname)) {
    try { const t = Date.parse((await res.clone().json()).last_forecast_reftime); if (Number.isFinite(t) && t > incaRef) incaRef = t; } catch { /* keep the old reference */ }
  }
  if (res.status === 429 && GUARDED.test(url.hostname)) {
    const ra = Number(res.headers.get('retry-after'));
    coolUntil = Date.now() + (Number.isFinite(ra) && ra > 0 ? ra * 1000 : 120_000);
  }
  if (RESUME_HOSTS && method === 'GET' && RESUME_HOSTS.test(url.hostname)) return resumable(res, url, host, input, init);
  return res;
};
