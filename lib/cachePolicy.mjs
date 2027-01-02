// Path → Content-Type / Cache-Control, per CLAUDE.md rule 8 and design.md §6.
// Products list their path-unique globs under `immutable`; everything else is a fixed path
// that may change and gets max-age=30. Defaulting to "mutable" is the safe side: a wrong
// "immutable" would pin stale bytes in browsers for a year, a wrong "mutable" only costs a
// revalidation.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const IMMUTABLE = 'public, max-age=31536000, immutable';
export const MUTABLE = 'public, max-age=30';

const TYPES = [
  ['.json.gz', 'application/gzip'],
  ['.json', 'application/json'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.jpg', 'image/jpeg'],
  ['.bin', 'application/octet-stream'],
  ['.tar', 'application/x-tar'],
  ['.xml', 'application/xml'],
  ['.gz', 'application/gzip'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.hash', 'text/plain'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.geojson', 'application/geo+json'],
];

// Always mutable whatever a product says: pointers and the fixed names of inventory §6.
const ALWAYS_MUTABLE = [/(^|\/)(index|meta|status|state|run|latest[^/]*)\.json(\.gz)?$/, /(^|\/)README\.md$/];

export function contentType(path) {
  const p = path.toLowerCase();
  for (const [ext, type] of TYPES) if (p.endsWith(ext)) return type;
  throw new Error(`unknown extension, no Content-Type rule: ${path}`);
}

/** Glob → RegExp. Supports `**` (any depth), `*` (one segment part), `?`. */
export function globRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function policyFor(product) {
  const imm = (product.immutable ?? []).map(globRe);
  return (path) => {
    const mutable = ALWAYS_MUTABLE.some((r) => r.test(path)) || !imm.some((r) => r.test(path));
    // Old line served everything raw (GitHub/jsDelivr) without Content-Encoding; bytes stay identical.
    return { contentType: contentType(path), cacheControl: mutable ? MUTABLE : IMMUTABLE };
  };
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export function loadProduct(name) {
  const p = JSON.parse(readFileSync(join(ROOT, 'products', `${name}.json`), 'utf8'));
  if (p.name !== name) throw new Error(`products/${name}.json: name mismatch`);
  return p;
}
