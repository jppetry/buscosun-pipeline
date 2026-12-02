#!/usr/bin/env node
// quiet --label <name> [--log-out <file>] [--last-line <file>] -- <command> [args...]
// Runs a producer and keeps its output out of the public Actions log: only exit code, duration
// and line counts are printed. With LOG_KEY set, the full output is written AES-256-GCM-encrypted
// to --log-out (uploaded as a short-lived artifact; decrypt locally with bin/decrypt-log.mjs).
// Without LOG_KEY the full output is discarded. --last-line writes the producer's last stdout line (its JSON summary,
// used for control flow such as a due run id) to a file; it is not printed.
import { spawn } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { oldLineOff, violations } from '../lib/oldline.mjs';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
if (sep < 0 || sep === argv.length - 1) { console.error('usage: quiet --label <name> [--log-out <file>] -- <command> [args...]'); process.exit(2); }
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 && i < sep ? argv[i + 1] : undefined; };
const label = opt('--label') ?? 'producer';
const logOut = opt('--log-out');
const lastLineOut = opt('--last-line');
const outChunks = [];
const [cmd, ...args] = argv.slice(sep + 1);

const chunks = [];
const t0 = Date.now();
const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', (b) => { chunks.push(b); outChunks.push(b); });
child.stderr.on('data', (b) => chunks.push(b));

// The encrypted log is also written while the producer runs (every QUIET_SAVE_SEC, default 20 s): a job that hits its
// time limit is killed without a chance to finish, and its log is the one that is needed.
const key = process.env.LOG_KEY;
let savedChunks = 0;
function saveLog() {
  if (!key || !logOut) return 'discarded';
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', createHash('sha256').update(key).digest(), iv);
  const enc = Buffer.concat([c.update(Buffer.concat(chunks)), c.final()]);
  writeFileSync(`${logOut}.tmp`, Buffer.concat([Buffer.from('BSL1'), iv, c.getAuthTag(), enc]));
  renameSync(`${logOut}.tmp`, logOut);
  savedChunks = chunks.length;
  return 'encrypted';
}
setInterval(() => { if (chunks.length > savedChunks) { try { saveLog(); } catch { /* the final write reports */ } } },
  Number(process.env.QUIET_SAVE_SEC || 20) * 1000).unref();
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));

child.on('error', (e) => { console.log(`[${label}] could not start (${e.code ?? 'error'})`); process.exit(1); });
child.on('close', (code, signal) => {
  const text = Buffer.concat(chunks).toString('utf8');
  const lines = text.split('\n').filter((l) => l.trim()).length;
  const warn = text.split('\n').filter((l) => /\b(warn|error|fehl|nicht|failed)/i.test(l)).length;
  let exit = code ?? (signal ? 128 : 1);
  // OLD_LINE=0: an attempt to read the old line is always an error, also when the producer (or a child of it) went on.
  const bad = oldLineOff() ? violations() : [];
  if (bad.length) { exit ||= 86; console.log(`::error::OLD_LINE=0: ${label} asked the old line for ${bad.length} path(s): ${bad.slice(0, 10).join(', ')}`); }
  if (lastLineOut) writeFileSync(lastLineOut, (Buffer.concat(outChunks).toString('utf8').split('\n').filter((l) => l.trim()).at(-1) ?? '') + '\n');
  const kept = saveLog();
  console.log(`[${label}] exit ${exit}${signal ? ` (${signal})` : ''} · ${((Date.now() - t0) / 1000).toFixed(1)} s · ${lines} log lines, ${warn} flagged · full log ${kept}`);
  process.exit(exit);
});
