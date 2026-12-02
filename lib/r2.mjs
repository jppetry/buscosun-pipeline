// Minimal S3 client for Cloudflare R2: SigV4 over node:crypto + fetch, no dependencies.
// Operations: put, copy, get, head, del. Retries on network errors, 429 and 5xx. Counts Class A / B.
// Never logs headers, signatures or URLs with credentials — only keys and status codes.
import { createHash, createHmac } from 'node:crypto';

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const encKey = (key) => key.split('/').map(enc).join('/');
const sha256hex = (b) => createHash('sha256').update(b).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();

export const stats = { classA: 0, classB: 0, free: 0, bytesUp: 0, bytesDown: 0, retries: 0 };

export function config(env = process.env) {
  const accountId = env.R2_ACCOUNT_ID;
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secret = env.R2_SECRET_ACCESS_KEY;
  const bucket = env.R2_BUCKET || 'buscosun-data';
  if (!accountId || !accessKeyId || !secret) throw new Error('R2 credentials missing (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)');
  // R2_ENDPOINT is optional; a template value with ${...} or a bucket path is ignored/normalised.
  let endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  if (env.R2_ENDPOINT && !env.R2_ENDPOINT.includes('${')) {
    try { endpoint = new URL(env.R2_ENDPOINT).origin; } catch { /* keep derived */ }
  }
  return { endpoint, bucket, accessKeyId, secret, region: env.R2_REGION || 'auto', publicBase: (env.R2_PUBLIC_BASE || 'https://cdn.buscosun-data.com').replace(/\/+$/, '') };
}

let cfg;
const C = () => (cfg ??= config());

function sign(method, key, headers, payloadHash, query = '') {
  const { endpoint, bucket, accessKeyId, secret, region } = C();
  const url = new URL(`${endpoint}/${bucket}/${encKey(key)}${query ? '?' + query : ''}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const h = { ...headers, host: url.host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash };
  const names = Object.keys(h).map((n) => n.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const canonical = [method, url.pathname, query, names.map((n) => `${n}:${lower[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  const kSig = hmac(hmac(hmac(hmac('AWS4' + secret, date), region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', kSig).update(toSign).digest('hex');
  lower.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  delete lower.host;
  return { url: url.toString(), headers: lower };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function request(method, key, { body, headers = {}, attempts = 4, ok = [200], cls }) {
  const payload = body == null ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body);
  const payloadHash = sha256hex(payload);
  // R2 compresses responses on the fly when asked (and then drops Content-Length, weakens the
  // ETag); we want the stored bytes and sizes as they are.
  if (method !== 'PUT') headers = { ...headers, 'accept-encoding': 'identity' };
  let last;
  for (let i = 1; i <= attempts; i++) {
    const { url, headers: h } = sign(method, key, headers, payloadHash);
    if (cls) stats[cls]++;
    try {
      const res = await fetch(url, { method, headers: h, body: method === 'PUT' ? payload : undefined, signal: AbortSignal.timeout(60_000) });
      if (ok.includes(res.status)) return res;
      const retry = res.status === 429 || res.status >= 500;
      const text = method === 'HEAD' ? '' : (await res.text()).slice(0, 200).replace(/\s+/g, ' ');
      last = Object.assign(new Error(`${method} ${key}: HTTP ${res.status} ${text.match(/<Code>([^<]+)/)?.[1] ?? ''}`.trim()), { status: res.status });
      if (!retry) throw last;
    } catch (e) {
      if (e.status && !(e.status === 429 || e.status >= 500)) throw e;
      last = e.status ? e : new Error(`${method} ${key}: ${e.name === 'TimeoutError' ? 'timeout' : e.code || e.message}`);
    }
    if (i < attempts) { stats.retries++; await sleep(500 * 2 ** (i - 1) + Math.random() * 250); }
  }
  throw last;
}

/** PUT an object. Returns its ETag. `ifMatch`/`ifNoneMatch` for conditional writes (412 → error with status 412). */
export async function put(key, body, { contentType, cacheControl, contentEncoding, ifMatch, ifNoneMatch } = {}) {
  if (!contentType || !cacheControl) throw new Error(`put ${key}: contentType and cacheControl are required`);
  const headers = { 'content-type': contentType, 'cache-control': cacheControl };
  if (contentEncoding) headers['content-encoding'] = contentEncoding;
  if (ifMatch) headers['if-match'] = ifMatch;
  if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch;
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const res = await request('PUT', key, { body: buf, headers, cls: 'classA' });
  stats.bytesUp += buf.length;
  return res.headers.get('etag');
}

/** Server-side copy inside the bucket (Class A), metadata included. Throws with status 404 when the source is gone. */
export async function copy(from, to) {
  const res = await request('PUT', to, { headers: { 'x-amz-copy-source': `/${C().bucket}/${encKey(from)}` }, cls: 'classA' });
  const text = await res.text(); // S3 may answer 200 and report the error in the body
  if (/<Error>/.test(text)) throw new Error(`copy ${from}: ${text.match(/<Code>([^<]+)/)?.[1] ?? 'error'}`);
}

/** GET an object. Returns { body: Buffer, etag, headers } or null on 404. */
export async function get(key) {
  try {
    const res = await request('GET', key, { cls: 'classB' });
    const body = Buffer.from(await res.arrayBuffer());
    stats.bytesDown += body.length;
    return { body, etag: res.headers.get('etag'), headers: Object.fromEntries(res.headers) };
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

/** HEAD an object. Returns { size, etag, contentType, cacheControl } or null on 404. */
export async function head(key) {
  try {
    const res = await request('HEAD', key, { cls: 'classB' });
    return { size: Number(res.headers.get('content-length')), etag: res.headers.get('etag'), contentType: res.headers.get('content-type'), cacheControl: res.headers.get('cache-control'), contentEncoding: res.headers.get('content-encoding') };
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

/** DELETE a single object (free on R2; DeleteObjects batch is not, so we never use it). */
export async function del(key) {
  await request('DELETE', key, { ok: [204, 200, 404], cls: 'free' });
}

/** Run `fn` over `items` with at most `n` in flight. Collects errors instead of failing fast. */
export async function parallel(items, n, fn) {
  const results = new Array(items.length);
  const errors = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try { results[i] = await fn(items[i], i); } catch (e) { errors.push({ item: items[i], error: e }); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return { results, errors };
}

export const publicUrl = (key) => `${C().publicBase}/${encKey(key)}`;
export const sha256 = (buf) => sha256hex(buf);
