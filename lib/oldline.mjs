// The old line (buscosun-data) — the ONE place that knows it. Two sides:
//
// 1. The switch `OLD_LINE` (repo variable, docs/deviations.md):
//      0      production never touches the old line. Every attempt is a hard error (lib/data-base.mjs, bin/old-line-guard.mjs,
//             bin/publish.mjs), never a fallback.
//      unset  as before the switch: HTTP reads of paths R2 does not serve pass through and are noted in METER_LOG.
//      1      like unset, plus the manual dev tool (bootstrap --from old).
//    Git checkouts of the old line no longer exist in production, whatever the switch says.
//
// 2. Read-only access for the COMPARISON tools (compare, drift, point-watch, point-ledger, input-check, lag-probe): anonymous,
//    blobless, depth 1, never a push. They may read whatever `OLD_LINE` says and must survive the old line being gone:
//    `reachable()` first, then a warning („alte Linie nicht erreichbar“), never red.
//    Their own switch `OLD_LINE_COMPARE` (repo variable): 0 = they do not read it either, as in a cut-off dry run, so the
//    R2 line has no contact with the old line at all. Unset = they compare.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';

export const OLD_NAME = 'jppetry/buscosun-data';
export const OLD_REPO = `https://github.com/${OLD_NAME}.git`;

export const oldLineOff = (env = process.env) => env.OLD_LINE === '0';
/** Dry run that behaves as if the old line were gone, for the comparison tools too (branches r2-cut/*). */
export const cutDryRun = (env = process.env) => env.OLD_LINE_CUT === '1';
/** The comparison tools do not read the old line: in a cut-off dry run, or for good with OLD_LINE_COMPARE=0. */
export const cutOff = (env = process.env) => cutDryRun(env) || env.OLD_LINE_COMPARE === '0';

/** Gate of the manual dev tools: they need OLD_LINE=1 set on purpose. */
export function requireDevOldLine(what, env = process.env) {
  if (env.OLD_LINE !== '1') throw new Error(`${what} reads the old line: manual dev tool, only with OLD_LINE=1 (now ${env.OLD_LINE || 'unset'})`);
}

const esc = OLD_NAME.replace('/', '\\/');
const PATHS = [
  new RegExp(`^https?:\\/\\/raw\\.githubusercontent\\.com\\/${esc}\\/(?:refs\\/heads\\/)?([^/]+)\\/(.+)$`, 'i'),
  new RegExp(`^https?:\\/\\/cdn\\.jsdelivr\\.net\\/gh\\/${esc}@([^/]+)\\/(.+)$`, 'i'),
];
const ANY = new RegExp(`^https?:\\/\\/(?:[^/]*\\.)?(?:github\\.com|githubusercontent\\.com|jsdelivr\\.net|jsdelivr\\.com)\\/(?:.*\\/)?${esc}(?:[@/?#.]|$)`, 'i');

/** An old-line URL → { ref, path } (path null: API, listing, git), anything else → null. */
export function oldLineUrl(href) {
  for (const re of PATHS) { const m = re.exec(href); if (m) return { ref: m[1], path: m[2].split(/[?#]/)[0] }; }
  return ANY.test(href) ? { ref: null, path: null } : null;
}

// Attempts with OLD_LINE=0 go to this file; bin/quiet.mjs prints it, bin/publish.mjs refuses to publish after one.
export const violationLog = (env = process.env) => env.OLD_LINE_LOG || null;
export function noteViolation(href, env = process.env) {
  const f = violationLog(env);
  if (f) appendFileSync(f, `${new Date().toISOString()} ${href.split('?')[0]}\n`);
}
export function violations(env = process.env) {
  const f = violationLog(env);
  if (!f || !existsSync(f)) return [];
  return [...new Set(readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ')[1]))];
}

// --- read access (comparison tools, dev tools) --------------------------------------------------

// GIT_CONFIG_GLOBAL/SYSTEM: the guard's URL rewrite (bin/old-line-guard.mjs) blocks production git, not the comparison tools.
const GIT_ENV = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
const git = (cwd, args) => {
  if (cutOff()) throw new Error(cutDryRun() ? 'old line cut off (OLD_LINE_CUT=1)' : 'comparison with the old line switched off (OLD_LINE_COMPARE=0)');
  return execFileSync('git', ['-c', 'credential.helper=', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 << 20, env: GIT_ENV() }).trim();
};

export function headSha(ref = 'main') {
  const sha = git(undefined, ['ls-remote', OLD_REPO, `refs/heads/${ref}`]).split(/\s/)[0];
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`ls-remote ${ref}: no sha`);
  return sha;
}

export const UNREACHABLE = 'alte Linie nicht erreichbar';

/** Heads of the given branches, or { ok: false, why } when the old line is gone or cannot be read (two attempts). */
export function reachable(refs = ['main']) {
  let why = '';
  for (let i = 0; i < 2; i++) {
    try { return { ok: true, shas: Object.fromEntries(refs.map((r) => [r, headSha(r)])) }; } catch (e) { why = String(e.stderr || e.message).trim().split('\n')[0].slice(0, 160); }
  }
  return { ok: false, why };
}

/** One warning, as an annotation on a runner. */
export const warnUnreachable = (tool, why) => console.log(`${process.env.GITHUB_ACTIONS ? `::warning title=${tool}::` : 'warning: '}${UNREACHABLE}${why ? ` (${why})` : ''}`);

/** Old-line tree under `prefixes` at commit `sha`: { path: gitBlobSha1 } (tree only, blobless depth-1, no file contents). */
export function lsTree({ dir, sha, prefixes }) {
  mkdirSync(dir, { recursive: true });
  if (!existsSync(`${dir}/.git`)) git(dir, ['init', '-q']);
  git(dir, ['fetch', '-q', '--depth=1', '--filter=blob:none', OLD_REPO, sha]);
  const out = {};
  for (const line of git(dir, ['ls-tree', '-r', sha, '--', ...prefixes.map((p) => p.replace(/\/$/, ''))]).split('\n')) {
    const m = /^\d+ blob ([0-9a-f]{40})\t(.+)$/.exec(line);
    if (m) out[m[2]] = m[1];
  }
  return out;
}

/** Raw URL of an old-line file at a commit or branch (anonymous, read-only). */
export const rawUrl = (sha, path) => `https://raw.githubusercontent.com/${OLD_NAME}/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`;
/** jsDelivr URL of an old-line file (what the app reads today). */
export const jsdelivrUrl = (ref, path) => `https://cdn.jsdelivr.net/gh/${OLD_NAME}@${ref}/${path}`;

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
