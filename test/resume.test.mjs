import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.RESUME_HOSTS = '^127\\.0\\.0\\.1$';
process.env.RESUME_MIN_BYTES = '1000';
process.env.RESUME_PAUSE_SEC = '0.01';
await import('../lib/fetch-meter.mjs');

const DATA = randomBytes(400_000);
let seen = [];
// /cut: every answer breaks after 150 kB · /changed: the file is another one at the resume · /busy: 503 at the resume
const server = createServer((req, res) => {
  seen.push(req.headers.range ?? null);
  const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
  const from = m ? Number(m[1]) : 0;
  if (m && req.url === '/busy') { res.writeHead(503); res.end(); return; }
  const changed = m && req.url === '/changed';
  const base = { etag: '"a"', 'accept-ranges': 'bytes' };
  if (m && !changed && req.headers['if-range'] === '"a"') res.writeHead(206, { ...base, 'content-length': DATA.length - from, 'content-range': `bytes ${from}-${DATA.length - 1}/${DATA.length}` });
  else res.writeHead(200, { ...base, etag: changed ? '"b"' : '"a"', 'content-length': DATA.length });
  const rest = DATA.subarray(changed ? 0 : from);
  if (rest.length <= 150_000) { res.end(rest); return; }
  res.write(rest.subarray(0, 150_000), () => setTimeout(() => res.destroy(), 30));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
after(() => server.close());
const url = (p) => `http://127.0.0.1:${server.address().port}${p}`;

test('resume: a download that breaks twice arrives complete and identical', async () => {
  seen = [];
  const res = await fetch(url('/cut'));
  assert.equal(res.url, url('/cut'));
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(DATA));
  assert.deepEqual(seen, [null, 'bytes=150000-', 'bytes=300000-']);
});

test('resume: another file version or a throttling source gives the error, no further request', async () => {
  for (const p of ['/changed', '/busy']) {
    seen = [];
    await assert.rejects(fetch(url(p)).then((r) => r.arrayBuffer()));
    assert.equal(seen.length, 2, p);
  }
});

test('resume: an abort by the caller is not resumed', async () => {
  seen = [];
  const ac = new AbortController();
  const res = await fetch(url('/cut'), { signal: ac.signal });
  ac.abort();
  await assert.rejects(res.arrayBuffer());
  assert.equal(seen.length, 1);
});

const bin = (f) => fileURLToPath(new URL(`../bin/${f}`, import.meta.url));

test('quiet: the encrypted log exists while the producer still runs', async () => {
  const log = join(mkdtempSync(join(tmpdir(), 'quiet-')), 'p.log.enc');
  const env = { ...process.env, LOG_KEY: 'test-key', QUIET_SAVE_SEC: '0.2' };
  const p = spawn(process.execPath, [bin('quiet.mjs'), '--label', 'x', '--log-out', log, '--', process.execPath, '-e', 'console.log("step one");setTimeout(()=>{},60000)'], { env, stdio: 'ignore' });
  for (let i = 0; i < 100 && !existsSync(log); i++) await new Promise((r) => setTimeout(r, 100));
  const d = spawnSync(process.execPath, [bin('decrypt-log.mjs'), log], { env, encoding: 'utf8' });
  p.kill();
  assert.match(d.stdout, /step one/);
});
