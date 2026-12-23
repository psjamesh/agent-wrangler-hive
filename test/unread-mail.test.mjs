import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HiveRuntime } from '../server/runtime.js';
import { deliveryState } from '../server/sessions.js';
import { collectWatchdog, createWatchdog, WATCHDOG_DEFAULTS } from '../server/watchdog.js';

const MIN = 60000;
const T0 = Date.parse('2026-12-16T10:00:00Z');

test('delivery state: a live paste and a woken dormant session are both delivered', () => {
  assert.deepEqual(deliveryState({ mode: 'live' }), { state: 'delivered', error: '' });
  // host.deliver resumes a dormant session and only then reports mode 'dormant'.
  assert.deepEqual(deliveryState({ mode: 'dormant' }), { state: 'delivered', error: '' });
});

test('delivery state: an unconfirmed wake or paste is uncertain, and an error or no result fails', () => {
  assert.equal(deliveryState({ mode: 'dormant', outcome: 'unknown', error: 'Woke the session but could not confirm' }).state, 'uncertain');
  assert.equal(deliveryState({ mode: 'live', outcome: 'unknown' }).state, 'uncertain');
  assert.equal(deliveryState({ mode: 'error', outcome: 'unknown' }).state, 'uncertain');
  assert.deepEqual(deliveryState({ mode: 'error', error: 'archived' }), { state: 'failed', error: 'archived' });
  assert.equal(deliveryState(null).state, 'failed');
  assert.equal(deliveryState({ mode: 'queued' }).state, 'uncertain');
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-unread-mail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rt = new HiveRuntime({ env: { AW_DATA_DIR: dir } });
  let now = T0;
  const sessions = { queen: { status: 'idle' }, rev: { status: 'idle' }, outsider: { status: 'idle' }, worker: { status: 'idle', dormant: true, lastActivity: now }, worker2: { status: 'idle', dormant: true } };
  const mail = { worker: [], worker2: [] };
  const sent = [];
  let deliverResult = { mode: 'dormant' };
  const host = {
    stores: { hive: rt },
    sessions: { get: id => sessions[id], list: () => Object.keys(sessions).map(sessionId => ({ sessionId })) },
    mail: { list: id => mail[id] || [] },
    deliver: async (id, text) => { sent.push({ id, text }); return deliverResult; },
  };
  rt.metadata.lifetime.attach(rt, host);
  const beads = { root: { id: 'root', status: 'open', kind: 'goal' }, ws: { id: 'ws', parentId: 'root', status: 'open', kind: 'workstream' } };
  rt.snapshots = { current: { loadedAt: now, error: null, graph: { beads, edges: [] } }, get graph() { return this.current.graph; } };
  rt.beads.status.state = 'ready';
  rt.metadata.mutate(d => { d.cells.cell = { id: 'cell', rootBeadId: 'root', enabled: true, queenSessionId: 'queen' }; });
  // The worker is waiting for review, which suppresses dormant_claim; this
  // flag must fire anyway.
  beads.work = { id: 'work', parentId: 'ws', kind: 'work', status: 'in_progress', ownerSessionId: 'worker', waitingFor: 'Waiting for review', updatedAt: new Date(now).toISOString(), evidence: [] };
  rt.metadata.mutate(d => { d.reviews.r = { id: 'r', cellId: 'cell', workBeadId: 'work', reviewerSessionId: 'rev', state: 'in_review', createdAt: now }; });
  const watchdog = createWatchdog({ runtime: rt, host, now: () => now });
  const unread = () => collectWatchdog(rt, host, rt.metadata.cell('cell'), now).filter(f => f.kind === 'unread_hive_mail');
  const post = (from, extra = {}, to = 'worker') => { const m = { id: `${to}_mail_${mail[to].length}`, from, fromLabel: `${from} label`, at: now, size: 10, state: 'unread', readAt: null, ...extra }; mail[to].push(m); return m; };
  return { rt, host, sessions, beads, mail, sent, watchdog, unread, post, advance: ms => { now += ms; }, now: () => now, setDeliver: r => { deliverResult = r; } };
}

test('unread Hive mail to a bound worker flags after ten minutes, even while it records a wait', t => {
  const f = fixture(t);
  assert.equal(WATCHDOG_DEFAULTS.unreadMailMinutes, 10);
  f.post('queen');
  f.advance(10 * MIN - 1); assert.deepEqual(f.unread(), []);
  f.advance(1);
  const [flag] = f.unread();
  assert.equal(flag.bead_id, 'work'); assert.equal(flag.session_id, 'worker'); assert.equal(flag.mail_id, 'worker_mail_0');
  assert.equal(flag.unread, 1); assert.equal(flag.wakeable, true);
  assert.match(flag.reason, /Session worker, working on work, has 1 unread message\(s\) from this hive's participants/);
  assert.match(flag.reason, /Unless the human has turned on Agent Wrangler's "Let mail and status notices wake dormant sessions" setting, your send_message stays queued/);
  assert.match(flag.reason, /hive_request_input \(session_id worker\)/);
  assert.equal(f.rt.metadata.read().cells.cell.watchdogFlags, undefined);
});

test('mail counts only when its sender took part in the hive when it was sent', t => {
  const f = fixture(t);
  f.post('outsider');
  f.post('worker');
  f.post('queen', { state: 'read', readAt: f.now() });
  f.advance(30 * MIN); assert.deepEqual(f.unread(), []);
  f.post('rev'); f.advance(10 * MIN);
  assert.equal(f.unread().length, 1);
  f.mail.worker.at(-1).state = 'read';
  assert.deepEqual(f.unread(), []);
  f.post('ext:hive'); f.advance(10 * MIN);
  assert.equal(f.unread()[0].from, 'ext:hive label');
  f.mail.worker.at(-1).state = 'read';
  // A reviewer's result mailed just after its review ended still counts.
  f.rt.metadata.mutate(d => Object.assign(d.reviews.r, { state: 'approved', completedAt: f.now() }));
  f.advance(5 * MIN); f.post('rev'); f.advance(10 * MIN);
  assert.equal(f.unread().length, 1);
  f.mail.worker.at(-1).state = 'read';
  // Later mail from that former reviewer is not Hive mail.
  f.advance(30 * MIN); f.post('rev'); f.advance(10 * MIN);
  assert.deepEqual(f.unread(), []);
  // Nor is mail sent before a helper was bound.
  f.post('helper');
  f.rt.metadata.mutate(d => { d.bindings.cell = [{ id: 'b', sessionId: 'helper', beadId: 'work', role: 'helper', note: '', boundBy: 'aw:queen', at: f.now() + MIN, active: true }]; });
  f.advance(10 * MIN); assert.deepEqual(f.unread(), []);
  f.post('helper'); f.advance(10 * MIN);
  assert.equal(f.unread().length, 1);
});

test('no flag for a closed cell, an archived or busy session, or a host without mail', t => {
  const f = fixture(t);
  f.post('queen'); f.advance(20 * MIN);
  assert.equal(f.unread().length, 1);
  f.beads.work.status = 'closed'; assert.deepEqual(f.unread(), []);
  f.beads.work.status = 'in_progress';
  f.sessions.worker = { status: 'working' }; assert.deepEqual(f.unread(), []);
  f.sessions.worker = { status: 'idle', archived: true }; assert.deepEqual(f.unread(), []);
  f.sessions.worker = { status: 'idle' };
  const live = f.unread();
  assert.equal(live.length, 1); assert.equal(live[0].wakeable, false);
  // Core projects a snoozed card as idle with snoozedUntil set.
  f.sessions.worker = { status: 'idle', dormant: true, snoozedUntil: f.now() + 60 * MIN };
  assert.equal(f.unread()[0].wakeable, false);
  delete f.host.mail; assert.deepEqual(f.unread(), []);
});

test('the watchdog wakes a dormant holder once per oldest unread message and the digest reports the outcome', async t => {
  const f = fixture(t);
  f.post('queen'); f.advance(10 * MIN);
  await f.watchdog.run();
  const wakes = () => f.sent.filter(m => m.id === 'worker');
  assert.equal(wakes().length, 1);
  assert.match(wakes()[0].text, /Unread mail: you have 1 unread message\(s\) from your hive's participants/);
  assert.match(wakes()[0].text, /Call read_mail now, then continue your work on work/);
  assert.deepEqual({ ...f.rt.metadata.cell('cell').mailWakes.worker.worker_mail_0, at: 0, finishedAt: 0 }, { state: 'delivered', error: '', at: 0, finishedAt: 0 });
  // The wake runs before the digest, so the queen's first notice reports it.
  const digest = f.sent.find(m => m.id === 'queen' && /unread_hive_mail/.test(m.text));
  assert.match(digest.text, /Hive woke it with a prompt to call read_mail/);
  f.advance(5 * MIN); await f.watchdog.run();
  assert.equal(wakes().length, 1);
  // A later message alone does not re-wake while the oldest is still unread.
  f.post('queen'); f.advance(15 * MIN); await f.watchdog.run();
  assert.equal(wakes().length, 1);
  // Once the worker reads its mail the receipt is pruned; new mail wakes again.
  for (const m of f.mail.worker) m.state = 'read';
  await f.watchdog.run();
  assert.equal(f.rt.metadata.cell('cell').mailWakes.worker, undefined);
  f.post('queen'); f.advance(10 * MIN); await f.watchdog.run();
  assert.equal(wakes().length, 2);
});

test('the receipt survives a working spell, so the same unread message never wakes twice', async t => {
  const f = fixture(t);
  f.post('queen'); f.advance(10 * MIN);
  await f.watchdog.run();
  f.sessions.worker = { status: 'working' };
  f.advance(MIN); await f.watchdog.run();
  assert.equal(f.rt.metadata.cell('cell').mailWakes.worker.worker_mail_0.state, 'delivered');
  f.sessions.worker = { status: 'idle', dormant: true };
  f.advance(MIN); await f.watchdog.run();
  assert.equal(f.sent.filter(m => m.id === 'worker').length, 1);
});

test('a failed, timed-out or interrupted wake is reported in the flag and not retried for the same message', async t => {
  const f = fixture(t);
  f.setDeliver({ mode: 'error', error: 'Session resumed but produced no live pane' });
  f.post('queen'); f.advance(10 * MIN);
  await f.watchdog.run();
  assert.equal(f.rt.metadata.cell('cell').mailWakes.worker.worker_mail_0.state, 'failed');
  assert.match(f.unread()[0].reason, /tried to wake it with a prompt to call read_mail \(failed: Session resumed but produced no live pane\)/);
  await f.watchdog.run();
  assert.equal(f.sent.filter(m => m.id === 'worker').length, 1);
  f.rt.metadata.mutate(d => { d.cells.cell.mailWakes.worker.worker_mail_0.state = 'sending'; });
  assert.match(f.unread()[0].reason, /interrupted before its result was recorded, so whether it arrived is unconfirmed/);
});

test('the watchdog never wakes a snoozed, live or archived holder, or one in a disabled hive', async t => {
  const f = fixture(t);
  f.post('queen'); f.advance(10 * MIN);
  f.sessions.worker = { status: 'idle', dormant: true, snoozedUntil: f.now() + 60 * MIN };
  await f.watchdog.run();
  f.sessions.worker = { status: 'snoozed', dormant: true };
  await f.watchdog.run();
  f.sessions.worker = { status: 'idle' };
  await f.watchdog.run();
  f.sessions.worker = { status: 'idle', dormant: true, archived: true };
  await f.watchdog.run();
  f.sessions.worker = { status: 'idle', dormant: true };
  f.rt.metadata.mutate(d => { d.cells.cell.enabled = false; });
  await f.watchdog.run();
  assert.deepEqual(f.sent.filter(m => m.id === 'worker'), []);
});

test('each wake is revalidated: disabling the hive during one send stops the next', async t => {
  const f = fixture(t);
  f.beads.work2 = { id: 'work2', parentId: 'ws', kind: 'work', status: 'in_progress', ownerSessionId: 'worker2', updatedAt: new Date(f.now()).toISOString(), evidence: [] };
  f.post('queen'); f.post('queen', {}, 'worker2'); f.advance(10 * MIN);
  f.host.deliver = async (id, text) => {
    f.sent.push({ id, text });
    if (id === 'worker' || id === 'worker2') f.rt.metadata.mutate(d => { d.cells.cell.enabled = false; });
    return { mode: 'dormant' };
  };
  await f.watchdog.run();
  assert.equal(f.sent.filter(m => m.id === 'worker' || m.id === 'worker2').length, 1);
});

test('a binding without a start time never makes old mail count', t => {
  const f = fixture(t);
  f.post('helper');
  f.rt.metadata.mutate(d => { d.bindings.cell = [{ id: 'b', sessionId: 'helper', beadId: 'work', role: 'helper', active: true }]; });
  f.advance(20 * MIN); assert.deepEqual(f.unread(), []);
});

test('every attempted message keeps its receipt while unread, so a changing oldest message never re-wakes', async t => {
  const f = fixture(t);
  const wakes = () => f.sent.filter(m => m.id === 'worker').map(m => m.text);
  f.post('queen'); f.advance(MIN); f.post('rev'); f.advance(10 * MIN);
  await f.watchdog.run();
  assert.equal(wakes().length, 1);
  // The queen changes, so the reviewer's later message becomes the oldest.
  f.rt.metadata.mutate(d => { d.cells.cell.queenSessionId = 'queen2'; });
  f.sessions.queen2 = { status: 'idle' };
  f.advance(MIN); await f.watchdog.run();
  assert.equal(wakes().length, 2);
  // The original queen returns: its message is oldest again but was already woken for.
  f.rt.metadata.mutate(d => { d.cells.cell.queenSessionId = 'queen'; });
  f.advance(MIN); await f.watchdog.run();
  assert.equal(wakes().length, 2);
  assert.deepEqual(Object.keys(f.rt.metadata.cell('cell').mailWakes.worker).sort(), ['worker_mail_0', 'worker_mail_1']);
});

test('a wake capped out of one pass is reported to the queen only once its outcome is known', async t => {
  const f = fixture(t);
  for (const n of [2, 3]) {
    f.sessions[`worker${n}`] = { status: 'idle', dormant: true };
    f.mail[`worker${n}`] = f.mail[`worker${n}`] || [];
    f.beads[`work${n}`] = { id: `work${n}`, parentId: 'ws', kind: 'work', status: 'in_progress', ownerSessionId: `worker${n}`, updatedAt: new Date(f.now()).toISOString(), evidence: [] };
  }
  for (const to of ['worker', 'worker2', 'worker3']) f.post('queen', {}, to);
  f.advance(10 * MIN);
  await f.watchdog.run();
  const woken = () => f.sent.filter(m => /^worker/.test(m.id)).map(m => m.id);
  assert.equal(woken().length, 2);
  const digests = () => f.sent.filter(m => m.id === 'queen' && /unread_hive_mail/.test(m.text)).map(m => m.text);
  assert.equal(digests().length, 1);
  const [left] = ['worker', 'worker2', 'worker3'].filter(id => !woken().includes(id));
  assert.ok(!digests()[0].includes(`Session ${left},`));
  f.setDeliver({ mode: 'dormant', outcome: 'unknown', error: 'Woke the session but could not confirm' });
  f.advance(MIN); await f.watchdog.run();
  assert.equal(woken().length, 3);
  assert.equal(digests().length, 2);
  assert.match(digests()[1], new RegExp(`Session ${left},[^\\n]*tried to wake it with a prompt to call read_mail \\(uncertain`));
});

test('unread info mail never counts as Hive mail to wake for', t => {
  const f = fixture(t);
  f.post('queen', { type: 'info' }); f.advance(30 * MIN);
  assert.deepEqual(f.unread(), []);
  f.post('queen', { type: 'action' }); f.advance(10 * MIN);
  assert.equal(f.unread().length, 1);
});

test('with info mail, the watchdog digest goes out as info mail while the dormant wake still uses deliver', async t => {
  const f = fixture(t);
  const mailed = [];
  Object.assign(f.host, { version: '2.9.0' });
  f.host.mail.send = (to, text, opts) => { mailed.push({ to, text, opts }); return { id: 'x' }; };
  f.post('queen'); f.advance(10 * MIN);
  await f.watchdog.run();
  assert.equal(f.sent.filter(m => m.id === 'worker').length, 1);
  assert.equal(f.sent.filter(m => m.id === 'queen').length, 0);
  const digest = mailed.find(m => m.to === 'queen' && /unread_hive_mail/.test(m.text));
  assert.deepEqual(digest.opts, { type: 'info' });
});
