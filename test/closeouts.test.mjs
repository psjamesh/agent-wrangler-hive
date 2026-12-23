import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HiveRuntime } from '../server/runtime.js';
import { createWatchdog, collectWatchdog, digestType } from '../server/watchdog.js';
import { syncCloseouts, queueCloseouts, resolveCloseout, closeoutContext } from '../server/closeouts.js';
import { reconcileInactiveBindings } from '../server/tracking.js';
import { bindSession } from '../server/ops.js';

const MIN = 60000;
const T0 = Date.parse('2026-11-12T10:00:00Z');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-closeouts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rt = new HiveRuntime({ env: { AW_DATA_DIR: dir } });
  let now = T0;
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const sessions = { queen: { status: 'idle' }, worker: { status: 'idle', lastActivity: T0 }, rev: { status: 'idle', lastActivity: T0 }, helper: { status: 'idle', lastActivity: T0 } };
  const sent = [], archived = [];
  const host = {
    stores: { hive: rt },
    sessions: {
      get: id => sessions[id],
      archive: async (id, opts) => { if (host.failArchive) throw new Error('core refused'); archived.push({ id, opts }); sessions[id].archived = true; await host.onArchive?.(id); },
    },
    deliver: async (id, text) => { sent.push({ id, text }); return { mode: 'live' }; },
  };
  rt.metadata.lifetime.attach(rt, host);
  const beads = { root: { id: 'root', status: 'open', kind: 'goal' }, ws: { id: 'ws', parentId: 'root', status: 'open', kind: 'workstream' } };
  rt.snapshots = { current: { loadedAt: now, error: null, graph: { beads, edges: [] } }, get graph() { return this.current.graph; } };
  rt.beads.status.state = 'ready';
  rt.beads.loadSnapshot = async () => rt.snapshots.graph;
  rt.metadata.mutate(d => { d.cells.cell = { id: 'cell', rootBeadId: 'root', enabled: true, queenSessionId: 'queen' }; });
  const bead = (id, extra = {}) => (beads[id] = { id, parentId: 'ws', kind: 'work', status: 'in_progress', updatedAt: new Date(now).toISOString(), evidence: [], ...extra });
  const bind = (id, sessionId, beadId, role) => rt.metadata.mutate(d => { (d.bindings.cell ||= []).push({ id, sessionId, beadId, role, active: true, at: now }); });
  const queen = { sessionId: 'queen', role: 'queen', cell: rt.metadata.cell('cell') };
  const advance = ms => { now += ms; t.mock.timers.setTime(now); rt.snapshots.current.loadedAt = now; };
  const watchdog = createWatchdog({ runtime: rt, host, now: () => now });
  const closeouts = () => Object.values(rt.metadata.read().closeouts);
  const flags = () => collectWatchdog(rt, host, rt.metadata.cell('cell'), now).filter(f => f.kind === 'closeout_due');
  return { rt, host, sessions, beads, sent, archived, bead, bind, queen, advance, watchdog, closeouts, flags, now: () => now };
}

function finished(f) {
  f.bead('done', { ownerSessionId: 'worker' });
  f.bind('b1', 'worker', 'done', 'worker');
  f.bind('b2', 'rev', 'done', 'reviewer');
  f.bind('b3', 'helper', 'done', 'investigator');
  f.bind('b4', 'queen', 'done', 'coordinator');
}

test('finishing a cell queues one closeout per bound session, never the queen, before the snapshot catches up', t => {
  const f = fixture(t);
  finished(f);
  queueCloseouts(f.rt, f.host, 'cell', ['done']);
  assert.deepEqual(f.closeouts().map(c => [c.sessionId, c.beadIds, c.state]).sort(), [['helper', ['done'], 'pending'], ['rev', ['done'], 'pending'], ['worker', ['done'], 'pending']]);
  syncCloseouts(f.rt, f.host, f.now());
  assert.equal(f.closeouts().filter(c => c.state === 'pending').length, 3, 'a stale snapshot does not cancel a just-queued closeout');
  f.beads.done.status = 'closed';
  f.advance(MIN);
  syncCloseouts(f.rt, f.host, f.now());
  assert.equal(f.closeouts().length, 3);
});

test('a cell closed outside hive_finish_bead is queued by the watchdog pass', async t => {
  const f = fixture(t);
  finished(f);
  f.beads.done.status = 'closed';
  await f.watchdog.run();
  assert.equal(f.closeouts().length, 3);
  assert.equal(f.sent.length, 0);
});

test('a closeout becomes due only once the session is free, and raises its own digest that repeats until resolved', async t => {
  const f = fixture(t);
  finished(f);
  f.bead('next', { ownerSessionId: 'rev' });
  f.bind('b5', 'rev', 'next', 'worker');
  f.sessions.helper.status = 'working';
  f.beads.done.status = 'closed';
  await f.watchdog.run();
  f.advance(29 * MIN);
  assert.deepEqual(f.flags(), []);
  f.advance(MIN);
  assert.deepEqual(f.flags().map(x => x.session_id), ['worker']);
  await f.watchdog.run();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /closeout_due: 1/);
  assert.match(f.sent[0].text, /hive_closeout_session/);
  await f.watchdog.run();
  assert.equal(f.sent.length, 1);
  f.advance(24 * 60 * MIN);
  await f.watchdog.run();
  assert.equal(f.sent.length, 2, 'an ignored closeout is raised again within the same queen generation');
  assert.equal(f.flags().find(x => x.session_id === 'worker').since, T0 + 30 * MIN);
  assert.ok(!f.flags().some(x => x.session_id === 'rev'), 'a session still on open work is not due');
  assert.ok(!f.flags().some(x => x.session_id === 'helper'), 'a working session is not due');
});

test('archive re-checks obligations, archives without children and ends every binding', async t => {
  const f = fixture(t);
  finished(f);
  f.bead('next');
  f.bind('b5', 'worker', 'next', 'worker');
  f.beads.done.status = 'closed';
  syncCloseouts(f.rt, f.host, f.now());
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'worker' }), /not archived: it is bound to open cell next/);
  assert.deepEqual(f.archived, []);
  f.beads.next.status = 'closed';
  f.sessions.worker.hasBackgroundShell = true;
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'worker' }), /background shell/);
  delete f.sessions.worker.hasBackgroundShell;
  f.sessions.worker.status = 'working';
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'worker' }), /working now/);
  f.sessions.worker.status = 'idle';
  const out = await resolveCloseout(f.rt, f.host, f.queen, { session_id: 'worker' });
  assert.equal(out.archived, true);
  assert.deepEqual(f.archived, [{ id: 'worker', opts: { cascade: false } }]);
  const bindings = f.rt.metadata.read().bindings.cell.filter(b => b.sessionId === 'worker');
  assert.ok(bindings.every(b => !b.active && b.unboundBecause === 'Closed out'));
  assert.equal(f.closeouts().find(c => c.sessionId === 'worker').state, 'archived');
  reconcileInactiveBindings(f.rt, f.host, f.now());
  syncCloseouts(f.rt, f.host, f.now());
  assert.equal(f.closeouts().find(c => c.sessionId === 'worker').state, 'archived');
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'worker' }), /no open closeout/);
});

test('only the queen resolves closeouts, and a failed archive leaves the closeout open', async t => {
  const f = fixture(t);
  finished(f);
  f.beads.done.status = 'closed';
  syncCloseouts(f.rt, f.host, f.now());
  await assert.rejects(resolveCloseout(f.rt, f.host, { ...f.queen, sessionId: 'worker', role: 'worker' }, { session_id: 'rev' }), /queen/);
  f.host.failArchive = true;
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'rev' }), /failed \(core refused\)/);
  const c = f.closeouts().find(x => x.sessionId === 'rev');
  assert.equal(c.state, 'pending');
  assert.equal(c.archive.state, 'failed');
  assert.ok(f.rt.metadata.read().bindings.cell.find(b => b.id === 'b2').active);
});

test('keep needs a reason and review date, and is raised again once the date passes', async t => {
  const f = fixture(t);
  finished(f);
  f.beads.done.status = 'closed';
  syncCloseouts(f.rt, f.host, f.now());
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'helper', decision: 'keep', review_at: '2026-11-20' }), /reason is required/);
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'helper', decision: 'keep', reason: 'Hosts the demo server' }), /review_at is required/);
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'helper', decision: 'keep', reason: 'x', review_at: '2026-11-01' }), /future/);
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'helper', decision: 'keep', reason: 'x', review_at: '2027-06-01' }), /within 90 days/);
  const out = await resolveCloseout(f.rt, f.host, f.queen, { session_id: 'helper', decision: 'keep', reason: 'Hosts the demo server', review_at: '2026-11-20' });
  assert.equal(out.review_at, '2026-11-20T00:00:00.000Z');
  f.advance(60 * MIN);
  assert.ok(!f.flags().some(x => x.session_id === 'helper'));
  assert.equal(closeoutContext(f.rt, f.host, f.rt.metadata.cell('cell')).find(c => c.session_id === 'helper').keep_reason, 'Hosts the demo server');
  f.advance(8 * 24 * 60 * MIN);
  const flag = f.flags().find(x => x.session_id === 'helper');
  assert.match(flag.reason, /review date has passed \(kept because: Hosts the demo server\)/);
});

test('closeouts end when the session is archived elsewhere and cancel when the cell reopens', t => {
  const f = fixture(t);
  finished(f);
  f.beads.done.status = 'closed';
  syncCloseouts(f.rt, f.host, f.now());
  f.sessions.rev.archived = true;
  f.advance(MIN);
  f.beads.done.status = 'open';
  syncCloseouts(f.rt, f.host, f.now());
  const state = Object.fromEntries(f.closeouts().map(c => [c.sessionId, c.state]));
  assert.deepEqual(state, { worker: 'cancelled', rev: 'ended', helper: 'cancelled' });
});

test('an archive whose core hooks run the watchdog first still records the queen archive', async t => {
  const f = fixture(t);
  finished(f);
  f.beads.done.status = 'closed';
  syncCloseouts(f.rt, f.host, f.now());
  f.host.onArchive = async () => { reconcileInactiveBindings(f.rt, f.host, f.now()); await f.watchdog.run(); };
  const out = await resolveCloseout(f.rt, f.host, f.queen, { session_id: 'worker', reason: 'Delivered' });
  assert.equal(out.closeout_ids.length, 1);
  const c = f.closeouts().find(x => x.sessionId === 'worker');
  assert.equal(c.state, 'archived');
  assert.equal(c.resolvedBy, 'aw:queen');
  assert.ok(f.rt.metadata.read().bindings.cell.filter(b => b.sessionId === 'worker').every(b => !b.active));
});

test('an open request or unacknowledged CI wait keeps a session from being due or archived', async t => {
  const f = fixture(t);
  finished(f);
  f.beads.done.status = 'closed';
  syncCloseouts(f.rt, f.host, f.now());
  f.rt.metadata.mutate(d => {
    d.requests.hreq_000000000001 = { id: 'hreq_000000000001', state: 'open', requesterSessionId: 'worker', cellId: 'cell', body: 'Merge?' };
    d.ciWaits.done = { id: 'ciwait_1', beadId: 'done', sessionId: 'rev', state: 'pending' };
  });
  f.advance(60 * MIN);
  assert.deepEqual(f.flags().map(x => x.session_id), ['helper']);
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'worker' }), /awaits an answer to request hreq_000000000001/);
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'rev' }), /unacknowledged CI wait on done/);
  assert.deepEqual(f.archived, []);
});

test('a kept session that has taken on open work is not raised at its review date', async t => {
  const f = fixture(t);
  finished(f);
  f.beads.done.status = 'closed';
  syncCloseouts(f.rt, f.host, f.now());
  await resolveCloseout(f.rt, f.host, f.queen, { session_id: 'worker', decision: 'keep', reason: 'Follow-up owed', review_at: '2026-11-13' });
  f.bead('follow', { ownerSessionId: 'worker' });
  f.advance(2 * 24 * 60 * MIN);
  assert.ok(!f.flags().some(x => x.session_id === 'worker'));
  f.beads.follow.status = 'closed';
  assert.ok(f.flags().some(x => x.session_id === 'worker'));
});

test('a host archive refusal without an exception keeps the closeout and bindings', async t => {
  const f = fixture(t);
  finished(f);
  f.beads.done.status = 'closed';
  syncCloseouts(f.rt, f.host, f.now());
  f.host.sessions.archive = async () => ({ archived: [], unclean: false, unpushed: [{ sessionId: 'rev', reason: 'unpushed commits' }] });
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'rev' }), /Core refused to archive rev: it has unpushed work/);
  const c = f.closeouts().find(x => x.sessionId === 'rev');
  assert.equal(c.state, 'pending');
  assert.equal(c.archive.state, 'refused');
  assert.equal(f.rt.metadata.read().bindings.cell.find(b => b.id === 'b2').active, true);
  syncCloseouts(f.rt, f.host, f.now());
  assert.equal(f.closeouts().find(x => x.sessionId === 'rev').state, 'pending');
});

test('an answered request whose answer is undelivered is still owed work', async t => {
  const f = fixture(t);
  finished(f);
  f.beads.done.status = 'closed';
  syncCloseouts(f.rt, f.host, f.now());
  f.rt.metadata.mutate(d => {
    d.requests.hreq_000000000002 = { id: 'hreq_000000000002', state: 'answered', requesterSessionId: 'rev', cellId: 'cell', answer: { text: 'Do the follow-up' }, delivery: { state: 'failed' } };
  });
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'rev' }), /answer to its request hreq_000000000002 has not been delivered/);
  f.rt.metadata.mutate(d => { d.requests.hreq_000000000002.delivery.state = 'delivered'; });
  assert.equal((await resolveCloseout(f.rt, f.host, f.queen, { session_id: 'rev' })).archived, true);
});

test('a session waiting on a permission prompt or in any unsettled status is not free', async t => {
  const f = fixture(t);
  finished(f);
  f.beads.done.status = 'closed';
  syncCloseouts(f.rt, f.host, f.now());
  Object.assign(f.sessions.rev, { status: 'needs-you', waitingReason: 'permission' });
  f.advance(60 * MIN);
  assert.ok(!f.flags().some(x => x.session_id === 'rev'));
  await assert.rejects(resolveCloseout(f.rt, f.host, f.queen, { session_id: 'rev' }), /its status is needs-you; it is waiting \(permission\)/);
  Object.assign(f.sessions.rev, { status: 'idle', waitingReason: 'api-error' });
  assert.ok(f.flags().some(x => x.session_id === 'rev'));
});

test('a session being archived cannot be bound or claim work until the archive settles', async t => {
  const f = fixture(t);
  finished(f);
  f.beads.done.status = 'closed';
  f.bead('next');
  syncCloseouts(f.rt, f.host, f.now());
  f.rt.snapshots.refresh = async () => f.rt.snapshots.current;
  const original = f.host.sessions.archive;
  let refused;
  f.host.sessions.archive = async (...args) => {
    refused = await bindSession(f.rt, f.host, { ...f.queen, cells: [{ cell: f.queen.cell, role: 'queen' }] }, { session_id: 'helper', bead_id: 'next', role: 'helper' }).catch(err => err);
    return original(...args);
  };
  await resolveCloseout(f.rt, f.host, f.queen, { session_id: 'helper' });
  assert.match(refused?.message || '', /being archived by its closeout/);
  assert.ok(!f.rt.metadata.read().bindings.cell.some(b => b.sessionId === 'helper' && b.beadId === 'next'));
});

test('a pending archive that never settles stops fencing and is marked uncertain', t => {
  const f = fixture(t);
  finished(f);
  f.beads.done.status = 'closed';
  syncCloseouts(f.rt, f.host, f.now());
  f.rt.metadata.mutate(d => { for (const c of Object.values(d.closeouts)) if (c.sessionId === 'rev') c.archive = { state: 'pending', at: f.now(), by: 'aw:queen' }; });
  f.advance(10 * MIN);
  syncCloseouts(f.rt, f.host, f.now());
  const c = f.closeouts().find(x => x.sessionId === 'rev');
  assert.equal(c.state, 'pending');
  assert.equal(c.archive.state, 'uncertain');
});

test('on a host with info mail, a closeout digest is still action mail', async t => {
  const f = fixture(t);
  f.host.version = '2.9.0';
  const info = [];
  f.host.mail = { send: async (id, text, opts) => { info.push({ id, text, type: opts.type }); return { id: 'm' }; } };
  finished(f);
  f.beads.done.status = 'closed';
  await f.watchdog.run();
  f.advance(30 * MIN);
  await f.watchdog.run();
  assert.equal(info.length, 0);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /hive_closeout_session/);
});

test('a digest is info only when every item is a notice or thread drift', () => {
  const item = kind => ({ cellId: 'cell', flag: { kind } });
  assert.equal(digestType([item('missing_helper_recovered'), item('blocked_status_migrated'), item('repeated_report')]), 'info');
  assert.equal(digestType([item('missing_helper_recovered'), item('closeout_due')]), 'action');
  assert.equal(digestType([item('missing_reservation_session')]), 'action');
  assert.equal(digestType([item('stale_approval'), item('cross_topic_answers')]), 'action');
  assert.equal(digestType([item('some_future_kind')]), 'action');
});
