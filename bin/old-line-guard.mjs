#!/usr/bin/env node
// old-line-guard — one early step of every production workflow. Sets OLD_LINE_LOG for the following steps and, with
// OLD_LINE=0, makes every git access to the old line fail (URL rewrite in the runner's global git config; the comparison
// tools ignore that config, lib/oldline.mjs). With OLD_LINE_CUT=1 (cut-off dry runs, branches r2-cut/*) the old line's HTTP
// hosts are also blocked in /etc/hosts and the comparison tools see the old line as gone.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { OLD_NAME, cutDryRun as cutOff, oldLineOff } from '../lib/oldline.mjs';

if (!process.env.GITHUB_ACTIONS) { console.error('old-line-guard changes the global git config: runners only'); process.exit(2); }
appendFileSync(process.env.GITHUB_ENV, `OLD_LINE_LOG=${join(process.env.RUNNER_TEMP, 'old-line.log')}\n`);
if (cutOff() && !oldLineOff()) { console.error('OLD_LINE_CUT=1 needs OLD_LINE=0'); process.exit(2); }
if (process.env.OLD_LINE_COMPARE === '0') console.log('[old-line] OLD_LINE_COMPARE=0 — the comparison tools do not read the old line either');
if (!oldLineOff()) { console.log(`[old-line] OLD_LINE=${process.env.OLD_LINE || 'unset'} — HTTP reads outside products/live.json pass through`); process.exit(0); }
for (const url of [`https://github.com/${OLD_NAME}`, `git@github.com:${OLD_NAME}`, `ssh://git@github.com/${OLD_NAME}`]) {
  execFileSync('git', ['config', '--global', '--add', 'url.https://old-line-off.invalid/.insteadOf', url]);
}
let blocked = [];
if (cutOff()) {
  blocked = ['raw.githubusercontent.com', 'cdn.jsdelivr.net', 'data.jsdelivr.com', 'purge.jsdelivr.net'];
  execFileSync('sudo', ['tee', '-a', '/etc/hosts'], { input: blocked.flatMap((h) => [`0.0.0.0 ${h}`, `:: ${h}`]).join('\n') + '\n', stdio: ['pipe', 'ignore', 'inherit'] });
}
// Proof in the log that the block works.
let open = false;
try { execFileSync('git', ['ls-remote', `https://github.com/${OLD_NAME}.git`, 'HEAD'], { stdio: 'ignore', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }); open = true; } catch { /* expected */ }
for (const h of blocked) { try { await fetch(`https://${h}/`, { signal: AbortSignal.timeout(5000) }); open = true; console.error(`[old-line] ${h} still answers`); } catch { /* expected */ } }
if (open) { console.error('[old-line] the block does not hold'); process.exit(1); }
console.log(`[old-line] OLD_LINE=0 — git blocked${blocked.length ? `, hosts blocked: ${blocked.join(', ')}` : ''}; other reads are hard errors`);
