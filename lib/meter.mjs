// Summary of lib/fetch-meter.mjs lines: per UTC hour and source group, request count and non-OK statuses.
import { existsSync, readFileSync } from 'node:fs';

/** Per hour and source group: requests and statuses from the fetch meter. Hosts are reduced to groups (no account ids). */
export function meterSummary(file, sinceMs = 0) {
  const out = {};
  if (!file || !existsSync(file)) return out;
  const group = (h) => (/geosphere\.at$/.test(h) ? 'geosphere' : /dwd\.de$/.test(h) ? 'dwd' : /admin\.ch$/.test(h) ? 'meteoswiss'
    : /eumetsat/.test(h) ? 'eumetsat' : /r2\.cloudflarestorage\.com$/.test(h) ? 'r2' : h === 'cdn.buscosun-data.com' ? 'r2 cdn'
    : h === 'rewrite' ? 'rewrite' : /github/.test(h) ? 'github' : 'other');
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const [iso, host, method, status] = line.split(' ');
    if (!status) continue;
    const ms = Date.parse(iso);
    if (!(ms >= sinceMs)) continue;
    const hour = iso.slice(0, 13);
    const g = group(host);
    const key = g === 'r2' ? `r2 ${method}` : status === 'held' ? `${g} held` : g;
    const b = ((out[hour] ??= {})[key] ??= { n: 0 });
    b.n++;
    if (status !== '200' && status !== '204' && status !== '304' && status !== '-') b[status] = (b[status] ?? 0) + 1;
  }
  return out;
}

