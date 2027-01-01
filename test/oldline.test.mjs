// Independence from the old line (OLD_LINE, docs/deviations.md): every rule that keeps it out of production.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OLD_NAME, oldLineUrl, oldLineOff, cutOff, cutDryRun, requireDevOldLine, rawUrl, jsdelivrUrl, violations, noteViolation, UNREACHABLE } from '../lib/oldline.mjs';
import { ownerOf, syncInputs, loadLive, loadProducts, covers } from '../lib/inputs.mjs';
import { diffRuns, pairRuns } from '../lib/drydiff.mjs';
import { withoutSide } from '../lib/drift.mjs';
import { mergeFiles } from '../bin/bootstrap.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'oldline-'));
// env without anything that reaches R2 or a runner
const cleanEnv = (extra) => {
  const e = { ...process.env, ...extra };
  for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'GITHUB_ACTIONS', 'NODE_OPTIONS', 'NODE_TEST_CONTEXT']) if (!(k in extra)) delete e[k];
  return e;
};
const node = (args, env = {}, cwd = ROOT) => spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: cleanEnv(env) });

test('old-line addresses: files with ref and path, API/listing/git without, other repos not at all', () => {
  assert.deepEqual(oldLineUrl(rawUrl('main', 'point/index.json')), { ref: 'main', path: 'point/index.json' });
  assert.deepEqual(oldLineUrl(`https://raw.githubusercontent.com/${OLD_NAME}/refs/heads/glacier/glacier/v1/a.json?x=1`), { ref: 'glacier', path: 'glacier/v1/a.json' });
  assert.deepEqual(oldLineUrl(jsdelivrUrl('main', 'obs/v1/latest.json')), { ref: 'main', path: 'obs/v1/latest.json' });
  for (const u of [`https://api.github.com/repos/${OLD_NAME}/commits/main`, `https://data.jsdelivr.com/v1/packages/gh/${OLD_NAME}@main`, `https://github.com/${OLD_NAME}.git`]) assert.deepEqual(oldLineUrl(u), { ref: null, path: null }, u);
  for (const u of ['https://cdn.buscosun-data.com/point/index.json', 'https://api.github.com/repos/jppetry/buscosun-pipeline/actions', `https://cdn.jsdelivr.net/gh/${OLD_NAME}-x@main/a`, 'https://opendata.dwd.de/a']) assert.equal(oldLineUrl(u), null, u);
});

test('switch: only OLD_LINE=0 is off, only OLD_LINE=1 opens the dev tools', () => {
  assert.equal(oldLineOff({ OLD_LINE: '0' }), true);
  for (const v of [undefined, '', '1']) assert.equal(oldLineOff({ OLD_LINE: v }), false);
  assert.doesNotThrow(() => requireDevOldLine('x', { OLD_LINE: '1' }));
  for (const v of [undefined, '', '0']) assert.throws(() => requireDevOldLine('x', { OLD_LINE: v }), /OLD_LINE=1/);
  const r = node(['bin/bootstrap.mjs', '--product', 'citytemp', '--key-prefix', '_test/x/', '--from', 'old'], { OLD_LINE: '0' });
  assert.equal(r.status, 1); assert.match(r.stderr, /only with OLD_LINE=1/);
});

test('OLD_LINE_COMPARE=0: the comparison tools do not touch the old line either (no git, no HTTP), and stay green', () => {
  assert.equal(cutOff({ OLD_LINE_COMPARE: '0' }), true);
  assert.equal(cutOff({ OLD_LINE_CUT: '1' }), true);
  for (const v of [undefined, '', '1']) assert.equal(cutOff({ OLD_LINE_COMPARE: v }), false);
  assert.equal(cutDryRun({ OLD_LINE_COMPARE: '0' }), false, 'the host block of the guard stays with the cut-off dry runs');
  // the reachability test throws before git runs: GIT_EXEC_PATH points nowhere, so any git call would fail differently
  const code = `import { reachable } from ${JSON.stringify(pathToFileURL(join(ROOT, 'lib/oldline.mjs')).href)}; console.log(JSON.stringify(reachable(['main'])));`;
  const r = node(['--input-type=module', '-e', code], { OLD_LINE_COMPARE: '0', GIT_EXEC_PATH: join(tmp(), 'none') });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, false); assert.match(out.why, /OLD_LINE_COMPARE=0/);
  const ic = node(['bin/input-check.mjs', '--snapshot', join(tmp(), 's.json'), '--cube-prefixes', 'point/'], { OLD_LINE_COMPARE: '0' });
  assert.equal(ic.status, 0); assert.match(ic.stdout + ic.stderr, new RegExp(`${UNREACHABLE}.*OLD_LINE_COMPARE=0`));
});

test('every workflow that runs a comparison tool passes OLD_LINE_COMPARE to all its jobs', () => {
  const tools = /bin\/(compare|input-check|drift|lag-probe|point-ledger|point-watch)\.mjs/;
  const wf = readdirSync(join(ROOT, '.github/workflows')).filter((f) => f.endsWith('.yml'));
  let n = 0;
  for (const f of wf) {
    const s = readFileSync(join(ROOT, '.github/workflows', f), 'utf8');
    if (!tools.test(s)) continue;
    n++;
    const top = s.slice(s.search(/^env:$/m), s.search(/^jobs:$/m));
    assert.ok(s.search(/^env:$/m) >= 0 && s.search(/^env:$/m) < s.search(/^jobs:$/m), `${f}: no top-level env`);
    assert.match(top, /^  OLD_LINE_COMPARE: \$\{\{ vars\.OLD_LINE_COMPARE \}\}$/m, f);
  }
  assert.ok(n >= 20, `only ${n} workflows`);
});

test('bootstrap: a restore of a part keeps the other files of the live manifest', () => {
  assert.deepEqual(mergeFiles({ files: { a: ['1'], b: ['2'] } }, { files: { b: ['3'] } }), { a: ['1'], b: ['3'] });
  assert.deepEqual(mergeFiles(null, { files: { b: ['3'] } }), { b: ['3'] });
});

test('bootstrap: a live target needs --live', () => {
  assert.equal(node(['bin/bootstrap.mjs', '--product', 'citytemp', '--key-prefix', '']).status, 2);
});

const preload = pathToFileURL(join(ROOT, 'lib/data-base.mjs')).href;
const producer = (url, env) => {
  const dir = tmp(), log = join(dir, 'old.log'), meter = join(dir, 'meter.log');
  // a producer that swallows its fetch error, behind a fake network
  const code = `try { await fetch(${JSON.stringify(url)}); } catch {} console.log('went on');`;
  writeFileSync(join(dir, 'net.mjs'), "globalThis.fetch = async (u) => { console.log('NET ' + (u.url ?? u)); return new Response('{}'); };");
  const r = node(['--import', pathToFileURL(join(dir, 'net.mjs')).href, '--import', preload, '--input-type=module', '-e', code], { OLD_LINE_LOG: log, METER_LOG: meter, ...env });
  const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
  return { ...r, log: read(log), meter: read(meter) };
};

test('data-base: a live prefix goes to R2 whatever the switch says', () => {
  for (const OLD_LINE of ['0', '']) {
    const r = producer(rawUrl('main', 'point/index.json'), { OLD_LINE });
    assert.equal(r.status, 0); assert.match(r.stdout, /NET https:\/\/cdn\.buscosun-data\.com\/point\/index\.json/); assert.equal(r.log, '');
  }
});

test('data-base: OLD_LINE=0 ends the process on any other old-line address, even if the producer swallows errors', () => {
  for (const url of [rawUrl('main', 'unknown/v1/a.json'), jsdelivrUrl('main', 'unknown/a.json'), `https://api.github.com/repos/${OLD_NAME}/commits`]) {
    const r = producer(url, { OLD_LINE: '0' });
    assert.equal(r.status, 86, url); assert.doesNotMatch(r.stdout, /NET|went on/); assert.ok(r.log.includes(url));
  }
  const on = producer(rawUrl('main', 'unknown/v1/a.json'), { OLD_LINE: '' });
  assert.equal(on.status, 0); assert.match(on.stdout, /NET https:\/\/raw/); assert.match(on.meter, /oldline unknown\/v1\/a\.json/);
});

test('data-base: other hosts and the own repo API are untouched', () => {
  const r = producer('https://api.github.com/repos/jppetry/buscosun-pipeline/actions', { OLD_LINE: '0' });
  assert.equal(r.status, 0); assert.match(r.stdout, /NET https:\/\/api\.github\.com/);
});

test('violations: read back once each, without query; quiet turns exit 0 into 86; publish refuses', () => {
  const dir = tmp(), f = join(dir, 'old.log'), env = { OLD_LINE_LOG: f, OLD_LINE: '0' };
  assert.deepEqual(violations(env), []);
  const q = (e) => node(['bin/quiet.mjs', '--label', 't', '--', process.execPath, '-e', '0'], e);
  assert.equal(q(env).status, 0);
  noteViolation('https://x/a?token=1', env); noteViolation('https://x/a', env);
  assert.deepEqual(violations(env), ['https://x/a']);
  const r = q(env);
  assert.equal(r.status, 86); assert.match(r.stdout, /::error::OLD_LINE=0/);
  assert.equal(q({ ...env, OLD_LINE: '' }).status, 0);
  mkdirSync(join(dir, 'tree'));
  const p = node(['bin/publish.mjs', '--product', 'citytemp', '--dir', join(dir, 'tree'), '--key-prefix', '_test/x/'], env);
  assert.notEqual(p.status, 0); assert.match(p.stdout + p.stderr, /old line/i);
});

test('inputs: owner of a prefix; a prefix R2 does not serve is an error, not a fallback', () => {
  assert.equal(ownerOf('point/').name, 'point');
  assert.equal(ownerOf('index.json').name, 'build');
  assert.equal(ownerOf('obs/v1m/').name, 'obs-mountain');
  assert.throws(() => ownerOf('unknown/'), /not in products\/live\.json/);
  assert.throws(() => ownerOf('ruc/'), /not in products\/live\.json/);
});

test('inputs: data before pointers, prune last, same manifests → nothing read again', async () => {
  const dir = tmp(), calls = [];
  const man = { product: 'p', updated: 'u1', files: { 'a/1.bin': ['1', 1], 'a/index.json': ['2', 1] } };
  const st = { product: 'static', updated: 's1', files: { 'a/hand.json': ['3', 1], 'z/other.json': ['4', 1] } };
  const opt = {
    products: [{ name: 'p', prefixes: ['a/'], pointers: ['a/index.json'] }, { name: 'static', prefixes: ['a/hand.json'] }], live: ['a/'],
    load: async (n) => (n === 'p' ? man : n === 'static' ? st : null),
    materialize: async (m, d, { filter }) => { const l = Object.keys(m.files).filter(filter); calls.push(...l); for (const f of l) { mkdirSync(join(d, 'a'), { recursive: true }); writeFileSync(join(d, f), 'x'); } return { files: l.length, reused: 0, fetched: l.length, errors: [] }; },
  };
  mkdirSync(join(dir, 'a')); writeFileSync(join(dir, 'a/stale.bin'), 'x');
  const r = await syncInputs(['a/'], dir, opt);
  assert.deepEqual(calls, ['a/hand.json', 'a/1.bin', 'a/index.json']);
  assert.deepEqual(r.stamps, { p: 'u1' });
  assert.equal(r.pruned, 1); assert.deepEqual(readdirSync(join(dir, 'a')).sort(), ['1.bin', 'hand.json', 'index.json']);
  assert.equal((await syncInputs(['a/'], dir, { ...opt, known: r.updated })).unchanged, true);
  assert.equal(calls.length, 3);
  await assert.rejects(syncInputs(['a/'], dir, { ...opt, load: async (n) => (n === 'static' ? st : null) }), /no manifest for p/);
});

const files = (d, re) => readdirSync(join(ROOT, d)).filter((f) => re.test(f)).map((f) => `${d}/${f}`);
const text = (f) => readFileSync(join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const WF = files('.github/workflows', /\.yml$/);

test('live.json covers every prefix a producer reads, and each has an owner', () => {
  const live = loadLive(), products = loadProducts();
  const used = WF.flatMap((f) => [...text(f).matchAll(/(?:--prefixes |INPUT_PREFIXES: )([a-z][\w./,-]+)/g)].flatMap((m) => m[1].split(',')));
  assert.ok(used.length > 15);
  // HTTP cross-reads of the producers (docs/independence.md §1)
  const http = ['point/', 'index.json', 'runs/', 'obs/v1/', 'obs/v1m/', 'atmo/v1/', 'glacier/v1/', 'sea/v1/', 'ruc/v1/', 'road/v1/', 'road/fc/v1/', 'radar/'];
  for (const p of [...used, ...http]) { assert.ok(live.some((l) => covers(l, p)), p); assert.ok(products.some((x) => (x.prefixes ?? []).some((y) => covers(y, p) || covers(p, y))), p); }
  for (const p of products) for (const x of p.prefixes ?? []) if (!x.endsWith('README.md')) assert.ok(live.some((l) => covers(l, x)), `${p.name}: ${x} not in live.json`);
});

test('static proof: the old line is named only in lib/oldline.mjs and comments', () => {
  const src = [...files('bin', /\.mjs$/), ...files('lib', /\.mjs$/), ...WF];
  for (const f of src) {
    if (f === 'lib/oldline.mjs') continue;
    for (const l of text(f).split('\n')) if (/jppetry\/buscosun-data/.test(l.replace(/^\s*(\/\/|#|\*).*/, ''))) assert.fail(`${f}: ${l.trim()}`);
  }
  // read access to the old line: comparison tools and the dev path of bootstrap only
  const readers = src.filter((f) => /\.mjs$/.test(f) && f !== 'lib/oldline.mjs' && /\b(headSha|reachable|lsTree|rawUrl|jsdelivrUrl|checkout)\b[^;]*oldline\.mjs/.test(text(f)));
  assert.deepEqual(readers.sort(), ['bin/bootstrap.mjs', 'bin/compare.mjs', 'bin/drift.mjs', 'bin/input-check.mjs', 'bin/lag-probe.mjs', 'bin/point-ledger.mjs', 'bin/point-watch.mjs']);
});

test('every production workflow: guard step, OLD_LINE env, bootstrap for dry runs only, producers with the preload', () => {
  const check = new Set(['compare', 'drift', 'health', 'lag-probe', 'ledger', 'point-watchdog', 'obs-watchdog', 'radar-watchdog', 'road-traffic-watchdog', 'airport-watchdog']);
  for (const f of WF) {
    if (check.has(f.split('/').at(-1).slice(0, -4))) continue;
    const s = text(f);
    assert.match(s, /^  OLD_LINE: \$\{\{/m, f);
    const jobs = (s.match(/repository|uses: \.\/pipeline\/\.github\/actions\/checkout-web/g) ?? []).length;
    assert.equal((s.match(/old-line-guard\.mjs/g) ?? []).length, Math.max(1, jobs), f);
    assert.doesNotMatch(s, /--from old|repository: /, f);
    for (const m of s.matchAll(/bin\/bootstrap\.mjs[^\n]*/g)) assert.match(m[0], /--key-prefix "\$KEY_PREFIX"/, f);
    for (const m of s.matchAll(/fetch-meter\.mjs([^\n]*)/g)) if (/--import=/.test(s.slice(m.index - 60, m.index))) assert.match(m[1], /data-base\.mjs/, `${f}: ${m[0]}`);
  }
});

test('dry runs of the same cycle: clock fields pass, values and one-sided files do not, untouched files are no result', () => {
  const run = (files) => ({ base: { 'x/old.json': ['o', 1], 'x/a.json': ['0', 1] }, files: { 'x/old.json': ['o', 1], ...files } });
  const by = (o) => (f) => (f in o ? Buffer.from(o[f]) : null);
  const a = run({ 'x/a.json': ['1', 1], 'x/b.bin': ['9', 1] });
  const eq = diffRuns(a, run({ 'x/a.json': ['2', 1], 'x/b.bin': ['9', 1] }), { bytesA: by({ 'x/a.json': '{"v":1,"updatedAt":1}' }), bytesB: by({ 'x/a.json': '{"v":1,"updatedAt":2}' }) });
  assert.deepEqual([eq.checked, eq.equal, eq.clock, eq.differ.length, eq.sameBase], [2, 1, 1, 0, true]);
  const ne = diffRuns(a, run({ 'x/a.json': ['2', 1] }), { bytesA: by({ 'x/a.json': '{"v":1}' }), bytesB: by({ 'x/a.json': '{"v":2}' }) });
  assert.equal(ne.differ.length, 1); assert.deepEqual(ne.onlyA, ['x/b.bin']);
});

test('dry runs: run directories named after the minute are paired', () => {
  const specs = { dir: 'r/v1', re: '^\\d{4}$' };
  assert.deepEqual(pairRuns(['r/v1/2114/a', 'r/v1/index.json'], ['r/v1/2113/a', 'r/v1/index.json'], specs), { 'r/v1/2113/a': 'r/v1/2114/a' });
  assert.deepEqual(pairRuns(['r/v1/2114/a'], ['r/v1/2114/a'], specs), {});
  const mk = (run) => ({ base: {}, files: { [`r/v1/${run}/a.json`]: [run, 1] } });
  const by = (v) => (f) => (f.endsWith('a.json') ? Buffer.from(JSON.stringify({ v, ms: Math.random() })) : null);
  const run = (v) => diffRuns(mk('2114'), mk('2113'), { product: { compareRunPairs: specs }, bytesA: by(1), bytesB: by(v) });
  assert.equal(run(1).clock, 1);
  assert.equal(run(2).differ.length, 1);
});

test('drift: without the old line only the buscosun-web side is compared', () => {
  assert.deepEqual(Object.keys(withoutSide({ 'data:a.yml': 1, 'web:b.yml': 2 }, 'data')), ['web:b.yml']);
});

test('drift with the old line gone: a warning, exit 0', () => {
  const dir = tmp(), bin = join(dir, 'web'); mkdirSync(join(bin, 'scripts'), { recursive: true });
  const bl = join(dir, 'b.json'); writeFileSync(bl, JSON.stringify({ files: { 'data:.github/workflows/a.yml': { sha: 'x', steps: {} } } }));
  const r = node(['bin/drift.mjs', '--web', bin, '--no-status', '--baseline', bl], { OLD_LINE: '0', OLD_LINE_CUT: '1' });
  assert.match(r.stdout + r.stderr, new RegExp(UNREACHABLE));
  assert.equal(r.status, 0);
});
