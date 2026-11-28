#!/usr/bin/env node
// npm run r2:check — S3 round trip under _test/, then the public path through the CDN.
// Prints only statuses and response headers relevant to caching/CORS, never credentials.
import * as r2 from '../lib/r2.mjs';
import { MUTABLE, IMMUTABLE } from '../lib/cachePolicy.mjs';

const ORIGIN = 'https://buscosun.com';
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = [];
const say = (k, v) => { out.push([k, v]); console.log(`${k.padEnd(34)} ${v}`); };
let fail = 0;
const check = (cond, k, v) => { say(`${cond ? 'ok  ' : 'FAIL'} ${k}`, v); if (!cond) fail++; };

const keyM = `_test/r2-check-${stamp}.json`;
const keyI = `_test/r2-check-${stamp}.png`;
const body = JSON.stringify({ check: stamp }) + '\n';
await r2.put(keyM, body, { contentType: 'application/json', cacheControl: MUTABLE });
await r2.put(keyI, Buffer.from('89504e470d0a1a0a', 'hex'), { contentType: 'image/png', cacheControl: IMMUTABLE });
const g = await r2.get(keyM);
check(g?.body.toString() === body, 'S3 put/get', g ? `${g.body.length} B, etag ${g.etag}` : 'missing');
const h = await r2.head(keyI);
check(h?.cacheControl === IMMUTABLE && h?.contentType === 'image/png', 'S3 head (headers stored)', `${h?.contentType} · ${h?.cacheControl}`);

const pub = async (key, method = 'GET') => {
  const res = await fetch(r2.publicUrl(key), { method, headers: { Origin: ORIGIN }, signal: AbortSignal.timeout(20_000) });
  if (method === 'GET') await res.arrayBuffer();
  const hd = (n) => res.headers.get(n) ?? '—';
  return { status: res.status, cc: hd('cache-control'), cf: hd('cf-cache-status'), acao: hd('access-control-allow-origin'), ct: hd('content-type'), age: hd('age'), expose: hd('access-control-expose-headers'), vary: hd('vary') };
};
for (const [key, label] of [[keyM, 'mutable .json'], [keyI, 'immutable .png']]) {
  const r1 = await pub(key);
  const r2b = await pub(key);
  say(`CDN ${label} #1`, `${r1.status} · cc "${r1.cc}" · cf ${r1.cf} · acao ${r1.acao} · expose ${r1.expose} · vary ${r1.vary} · ${r1.ct}`);
  check(r2b.cf === 'HIT', `CDN ${label} #2 HIT`, `${r2b.status} · cf ${r2b.cf} · age ${r2b.age} · acao ${r2b.acao}`);
  check(r1.acao === ORIGIN || r1.acao === '*', `CDN ${label} CORS`, r1.acao);
}
const missing = `_test/missing-${stamp}.json`;
const m1 = await pub(missing, 'HEAD');
const m2 = await pub(missing, 'HEAD');
say('CDN HEAD missing #1', `${m1.status} · cf ${m1.cf} · cc "${m1.cc}"`);
say('CDN HEAD missing #2', `${m2.status} · cf ${m2.cf} · age ${m2.age} (HIT = 404 is cached)`);

await r2.del(keyM);
await r2.del(keyI);
check((await r2.head(keyM)) === null, 'S3 delete', 'gone');
console.log(`\nClass A ${r2.stats.classA}, Class B ${r2.stats.classB}, ${fail} failed`);
process.exit(fail ? 1 : 0);
