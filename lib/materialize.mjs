// Materialise manifest entries from R2 into a directory (S3 GetObject = Class B), sha-checked. A local file with the
// manifest's sha is reused without a request (actions/cache keeps trees between runs).
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import * as r2 from './r2.mjs';
import { walk } from './manifest.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');

/** → { files, reused, fetched, pruned, errors } — `filter(path)` limits the entries; `prune`: prefixes to clean locally. */
export async function materializeManifest(m, dir, { keyPrefix = '', filter = () => true, parallel = 16, prune = null } = {}) {
  const paths = Object.keys(m.files).filter(filter);
  let reused = 0, fetched = 0;
  const { errors } = await r2.parallel(paths, parallel, async (p) => {
    const file = join(dir, p);
    if (existsSync(file) && sha(readFileSync(file)) === m.files[p][0]) { reused++; return; }
    const o = await r2.get(keyPrefix + p);
    if (!o) throw new Error('missing in R2');
    if (sha(o.body) !== m.files[p][0]) throw new Error('sha mismatch');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, o.body);
    fetched++;
  });
  // `prune`: local files under the given prefixes that the manifest no longer lists go (a cached tree from an earlier
  // run must not carry slots the product has dropped).
  let pruned = 0;
  if (prune) {
    const keep = new Set(paths);
    for (const rel of Object.keys(walk(dir, prune))) if (!keep.has(rel)) { rmSync(join(dir, rel), { force: true }); pruned++; }
  }
  return { files: paths.length, reused, fetched, pruned, errors };
}
