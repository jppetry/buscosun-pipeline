import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relabelJudge, prevSlot } from '../lib/relabel.mjs';
import { judgePoint, jobConclusion, planCatchUp, throttled, STALE_MIN } from '../lib/pointwatch.mjs';

// ── relabel ────────────────────────────────────────────────────────────────────────────────────────────────────────
const DIR = 'radar/img/v1/inca';
const LEADS = [15, 30, 45, 60, 75, 90, 105, 120];
const f = (l) => `f${String(l).padStart(3, '0')}.png`;
// a run's frames: dry (one sha) up to lead 60, then distinct per run and lead
const run = (id) => Object.fromEntries(LEADS.map((l) => [f(l), l <= 60 ? 'dry' : `${id}-${l}`]));
function side(slots) {
  const files = {};
  for (const [st, frames] of Object.entries(slots)) for (const [name, sha] of Object.entries(frames)) files[`${DIR}/${st}/${name}`] = sha;
  return { keys: Object.keys(files), sha: (k) => files[k] };
}
const RL = { dir: DIR, stepMin: 15 };
const drop = (frames, ...leads) => Object.fromEntries(Object.entries(frames).filter(([n]) => !leads.map(f).includes(n)));

test('relabel: prevSlot steps back across the hour and the day', () => {
  assert.equal(prevSlot('20261130T2115', 15), '20261130T2100');
  assert.equal(prevSlot('20261201T0000', 15), '20261130T2345');
});

test('relabel: 30.11. chain — old 21:15 = run 21:00, old 21:30 = run 21:15; R2 correct; dry leading frames', () => {
  const old = side({ '20261130T2100': run('2100'), '20261130T2115': drop(run('2100'), 15), '20261130T2130': drop(run('2115'), 15) });
  const r2 = side({ '20261130T2100': run('2100'), '20261130T2115': run('2115'), '20261130T2130': run('2130') });
  const j = relabelJudge(RL, old, r2);
  assert.deepEqual(j('20261130T2115'), { via: 'own' });
  assert.deepEqual(j('20261130T2130'), { via: 'r2' }); // own previous slot is relabelled too → proven against R2
  assert.equal(j('20261130T2100'), null);
});

test('relabel: all-dry frames prove nothing', () => {
  const dry = Object.fromEntries(LEADS.map((l) => [f(l), 'dry']));
  const j = relabelJudge(RL, side({ '20261130T2100': dry, '20261130T2115': dry }), side({ '20261130T2100': dry, '20261130T2115': dry }));
  assert.equal(j('20261130T2115'), null);
});

test('relabel: R2 relabelled too (or alone) → not explained', () => {
  const old = side({ '20261130T2100': run('2100'), '20261130T2115': run('2100') });
  const both = side({ '20261130T2100': run('2100'), '20261130T2115': run('2100') });
  assert.equal(relabelJudge(RL, old, both)('20261130T2115'), null);
  const oldOk = side({ '20261130T2100': run('2100'), '20261130T2115': run('2115') });
  assert.equal(relabelJudge(RL, oldOk, both)('20261130T2115'), null);
});

test('relabel: too few common frames prove nothing', () => {
  const old = side({ '20261130T2100': { [f(90)]: 'a', [f(105)]: 'b', [f(120)]: 'c' }, '20261130T2115': { [f(90)]: 'a', [f(105)]: 'b', [f(120)]: 'c' } });
  assert.equal(relabelJudge(RL, old, side({}))('20261130T2115'), null);
});

// ── point watch ────────────────────────────────────────────────────────────────────────────────────────────────────
const T = (hhmm) => Date.parse(`2026-11-30T${hhmm}:00Z`);
const idx = (publishedAt, t1, t2 = '2026113000', t3 = '2026113000') => ({ publishedAt, latestByTier: { t1: { run: t1 }, t2: { run: t2 }, t3: { run: t3 } } });
const job = (name, conclusion, hhmm, runId = 1) => ({ name, conclusion, completedAt: `2026-11-30T${hhmm}:00Z`, runId });

test('point watch: healthy line is green', () => {
  const v = judgePoint({ now: T('08:20'), r2: idx('2026-11-30T07:55:00Z', '2026113006'), old: idx('2026-11-30T07:56:00Z', '2026113006'), jobs: [job('stations-s', 'success', '07:55'), job('t1', 'success', '07:58')] });
  assert.equal(v.ok, true);
  assert.deepEqual(v.warn, []);
});

test('point watch: 30.11. outage is red by 09:20 (stale and two failed stations-s runs)', () => {
  const r2 = idx('2026-11-30T07:04:01Z', '2026113003');
  const old = idx('2026-11-30T08:56:00Z', '2026113006');
  const at0820 = judgePoint({ now: T('08:20'), r2, old, jobs: [job('t1', 'failure', '07:58'), job('stations-s', 'failure', '07:55'), job('stations-s', 'success', '07:05')] });
  assert.equal(at0820.ok, true, 'one failure and one check behind are warnings');
  assert.equal(at0820.warn.length, 3);
  const at0920 = judgePoint({ now: T('09:20'), r2, old, state: at0820.state, jobs: [job('t1', 'failure', '07:58'), job('stations-s', 'failure', '08:55'), job('stations-s', 'failure', '07:55')] });
  assert.equal(at0920.ok, false);
  assert.ok(at0920.red.some((m) => m.startsWith('stale:')), `age > ${STALE_MIN} min`);
  assert.ok(at0920.red.some((m) => m.startsWith('behind: t1')));
  assert.ok(at0920.red.some((m) => m.startsWith('failing: point job stations-s')));
});

test('point watch: R2 ahead of the old line is fine; behind state clears', () => {
  const v = judgePoint({ now: T('23:20'), r2: idx('2026-11-30T22:55:00Z', '2026113021'), old: idx('2026-11-30T22:42:00Z', '2026113018'), state: { behind: { t1: { oldRun: '2026113018', since: 'x', seen: 5 } } } });
  assert.equal(v.ok, true);
  assert.deepEqual(v.state.behind, {});
});

const cj = (name, conclusion, start, end, runId, live = 'schedule') => ({ name, conclusion, startedAt: `2026-11-30T${start}:00Z`, completedAt: end && `2026-11-30T${end}:00Z`, runId, live });
const plan = (jobs, more = {}) => planCatchUp({ now: T('12:20'), jobs, waiting: 0, rows: { 1: { bad: { 'other 404': 2 } }, 2: {} }, ...more });

test('catch-up: a failed or timed-out tier is started once; t1 before t3', () => {
  const t3 = cj('t3', 'timed_out', '10:05', '10:45', 1);
  assert.deepEqual(plan([t3]), { tier: 't3', runId: 1 });
  assert.deepEqual(plan([t3, cj('t1', 'failure', '11:00', '11:30', 2)]), { tier: 't1', runId: 2 });
  assert.equal(plan([t3, cj('t3', 'failure', '11:00', '11:30', 9, 'dispatch')]), null, 'one attempt, whatever its outcome');
  assert.equal(plan([t3, cj('t3', null, '12:00', null, 9, 'dispatch')]), null, 'running');
  assert.deepEqual(plan([t3, cj('t3', 'success', '08:00', '08:10', 9, 'dispatch')]), { tier: 't3', runId: 1 }, 'an older dispatch is no attempt');
});

test('catch-up: nothing after success, when a run waits, when throttled, unknown, too old or stopped by hand', () => {
  const t3 = cj('t3', 'timed_out', '10:05', '10:45', 1);
  assert.equal(plan([t3, cj('t3', 'success', '11:00', '11:10', 2)]), null);
  assert.equal(plan([t3], { waiting: 1 }), null);
  assert.equal(plan([t3], { rows: { 1: { bad: { 'dwd 503': 1 } } } }), null);
  assert.equal(plan([t3], { rows: {} }), null);
  assert.equal(plan([cj('t3', 'failure', '05:00', '05:30', 1)]), null);
  assert.equal(plan([cj('t3', 'cancelled', '11:00', '11:05', 1)]), null);
  assert.equal(plan([cj('stations-s', 'failure', '11:00', '11:30', 1)]), null);
  assert.equal(throttled({ bad: { 'r2 PUT 503': 1 } }), false);
});

test('a cancelled job is a time limit hit only after a long run', () => {
  const j = (min) => ({ conclusion: 'cancelled', started_at: '2026-12-02T10:00:00Z', completed_at: new Date(Date.parse('2026-12-02T10:00:00Z') + min * 60_000).toISOString() });
  assert.equal(jobConclusion(j(40)), 'timed_out');
  assert.equal(jobConclusion(j(3)), 'cancelled');
});

test('point watch: skipped and cancelled jobs do not count; unreadable R2 index is red', () => {
  const v = judgePoint({ now: T('10:00'), r2: null, old: null, jobs: [job('t1', 'skipped', '09:00'), job('t1', 'cancelled', '08:00')] });
  assert.equal(v.ok, false);
  assert.deepEqual(v.red, ['R2 point/index.json unreadable']);
});
