#!/usr/bin/env node
// local-remote <dir> — turns a materialised tree into a Git clone whose `origin` is a throw-away local bare repo holding
// exactly that tree (branch main). Producers that publish with git themselves (fetch origin main → checkout -B →
// commit → push) then run unchanged; afterwards <dir> is the state they pushed, and bin/publish.mjs takes it to R2.
// Nothing leaves the runner: the remote is a directory next to <dir>.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const dir = resolve(process.argv[2] ?? '');
if (!process.argv[2]) { console.error('usage: local-remote <dir>'); process.exit(2); }
const bare = `${dir}.remote.git`;
const env = { ...process.env, GIT_AUTHOR_NAME: 'r2-line', GIT_AUTHOR_EMAIL: 'r2-line@localhost', GIT_COMMITTER_NAME: 'r2-line', GIT_COMMITTER_EMAIL: 'r2-line@localhost' };
const git = (cwd, ...a) => execFileSync('git', ['-c', 'core.autocrlf=false', ...a], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 << 20 }).trim();
git(dir, 'init', '-q', '-b', 'main');
git(dir, 'config', 'user.name', 'r2-line');
git(dir, 'config', 'user.email', 'r2-line@localhost');
git(dir, 'add', '-A');
git(dir, 'commit', '-q', '--allow-empty', '-m', 'R2 state');
git(resolve(dir, '..'), 'clone', '-q', '--bare', dir, bare);
git(dir, 'remote', 'add', 'origin', `file://${bare.replace(/\\/g, '/')}`);
git(dir, 'fetch', '-q', 'origin');
git(dir, 'branch', '-q', '-u', 'origin/main');
console.log(`[local-remote] ${git(dir, 'ls-files').split('\n').filter(Boolean).length} files committed, origin = local bare repo`);
