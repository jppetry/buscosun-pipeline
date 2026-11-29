// Read-only access to the old line (buscosun-data, public): anonymous, blobless, depth-1 fetch of a
// fixed commit, sparse checkout of the given paths. Never pushes, never configures a remote with
// credentials.
import { execFileSync } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';

export const OLD_REPO = 'https://github.com/jppetry/buscosun-data.git';

const git = (cwd, args) => execFileSync('git', ['-c', 'credential.helper=', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();

export function headSha(ref = 'main') {
  const out = execFileSync('git', ['-c', 'credential.helper=', 'ls-remote', OLD_REPO, `refs/heads/${ref}`], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  const sha = out.split(/\s/)[0];
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`ls-remote ${ref}: no sha`);
  return sha;
}

/** Old-line tree under `prefixes` at commit `sha`: { path: gitBlobSha1 } (tree only, blobless depth-1, no file contents). */
export function lsTree({ dir, sha, prefixes }) {
  mkdirSync(dir, { recursive: true });
  if (!existsSync(`${dir}/.git`)) git(dir, ['init', '-q']);
  git(dir, ['fetch', '-q', '--depth=1', '--filter=blob:none', OLD_REPO, sha]);
  const out = {};
  const list = execFileSync('git', ['ls-tree', '-r', sha, '--', ...prefixes.map((p) => p.replace(/\/$/, ''))], { cwd: dir, encoding: 'utf8', maxBuffer: 256 << 20 });
  for (const line of list.split('\n')) {
    const m = /^\d+ blob ([0-9a-f]{40})\t(.+)$/.exec(line);
    if (m) out[m[2]] = m[1];
  }
  return out;
}

/** Raw URL of an old-line file at a commit (anonymous, read-only). */
export const rawUrl = (sha, path) => `https://raw.githubusercontent.com/jppetry/buscosun-data/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`;

/** Materialise `paths` (files or dirs, no-cone patterns) of commit `sha` into `dir`. */
export function checkout({ dir, sha, paths }) {
  mkdirSync(dir, { recursive: true });
  if (!existsSync(`${dir}/.git`)) {
    git(dir, ['init', '-q']);
    git(dir, ['remote', 'add', 'origin', OLD_REPO]);
  }
  git(dir, ['fetch', '-q', '--depth=1', '--filter=blob:none', 'origin', sha]);
  const patterns = paths.map((p) => '/' + p.replace(/^\/+/, ''));
  git(dir, ['sparse-checkout', 'set', '--no-cone', ...patterns]);
  git(dir, ['checkout', '-q', '--detach', sha]);
  return sha;
}
