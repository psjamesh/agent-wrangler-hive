import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HiveRuntime } from '../server/runtime.js';
import { collectWatchdog, createWatchdog, setWatchdogSettings } from '../server/watchdog.js';
import { startReviewRound } from '../server/reviews.js';

const MIN = 60000;
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-watchdog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rt = new HiveRuntime({ env: { AW_DATA_DIR: dir } });
  let now = 200000000;
  const sessions = { queen: {}, reviewer: { status: 'working' }, worker: { status: 'working', lastActivity: now } };
  const sent = [];
  const host = { stores: { hive: rt }, sessions: { get: id => sessions[id] }, deliver: async (id, text) => { sent.push({ id, text }); return { mode: 'live' }; } };
  rt.metadata.lifetime.attach(rt, host);
  const beads = { root: { id: 'root', status: 'open', kind: 'goal' }, ws: { id: 'ws', parentId: 'root', status: 'open', kind: 'workstream' }, work: { id: 'work', parentId: 'ws', status: 'in_progress', ownerSessionId: 'worker', updatedAt: now } };
  rt.snapshots = { current: { loadedAt: now, error: null, graph: { beads, edges: [] } }, get graph() { return this.current.graph; } };
  rt.beads.status.state = 'ready';
  rt.metadata.mutate(d => { d.cells.cell = { id: 'cell', rootBeadId: 'root', enabled: true, queenSessionId: 'queen' }; });
  const watchdog = createWatchdog({ runtime: rt, host, now: () => now });
  const flags = () => collectWatchdog(rt, host, rt.metadata.cell('cell'), now);
  return { rt, host, sessions, beads, sent, watchdog, flags, now: () => now, advance: ms => { now += ms; } };
}

test('each timed condition flags at its boundary and carries subject, reason and age', t => {
  const f = fixture(t);
  f.rt.metadata.mutate(d => {
    d.reviews.r = { id: 'r', cellId: 'cell', workBeadId: 'work', reviewerSessionId: 'reviewer', state: 'requested', createdAt: f.now() };
    d.conversation.cell = [{ id: 'message', author: 'human', at: f.now(), response: { required: true }, beadId: 'work' }];
  });
  f.beads.work.waitingFor = 'prerequisite';
  assert.deepEqual(f.flags(), []);
  f.advance(30 * MIN);
  assert.deepEqual(f.flags().map(x => x.kind), ['unanswered_message']);
  f.advance(30 * MIN);
  assert.deepEqual(f.flags().map(x => x.kind).sort(), ['stuck_review', 'unanswered_message']);
  f.advance(23 * 60 * MIN);
  assert.deepEqual(f.flags().map(x => x.kind).sort(), ['stale_wait', 'stuck_review', 'unanswered_message']);
  const wait = f.flags().find(x => x.kind === 'stale_wait');
  assert.equal(wait.bead_id, 'work'); assert.equal(wait.session_id, 'worker');
  assert.equal(wait.age_ms, 24 * 60 * MIN); assert.match(wait.reason, /wait/i);
  f.rt.metadata.mutate(d => { d.reviews.r.state = 'approved'; d.conversation.cell[0].response.answers = [{ messageId: 'answer' }]; d.conversation.cell.push({ id: 'answer', author: 'session', sessionId: 'queen', at: f.now() }); });
  f.beads.work.waitingFor = '';
  assert.deepEqual(f.flags(), []);
});

test('stuck reviews time each reopened round from its request, not creation or later updates', t => {
  const f = fixture(t);
  t.mock.method(Date, 'now', f.now);
  f.rt.metadata.mutate(d => {
    d.reviews.r = { id: 'r', cellId: 'cell', workBeadId: 'work', state: 'approved', createdAt: f.now(), verdict: { value: 'approved' } };
  });
  f.advance(4 * 60 * MIN);
  const requestedAt = f.now();
  startReviewRound(f.rt, 'r', { commit: 'next' });
  assert.deepEqual(f.flags(), []);
  f.advance(60 * MIN - 1);
  f.rt.metadata.mutate(d => { d.reviews.r.updatedAt = f.now(); });
  assert.deepEqual(f.flags(), []);
  f.advance(1);
  const flag = f.flags().find(x => x.kind === 'stuck_review');
  assert.equal(flag?.age_ms, 60 * MIN);
  assert.equal(flag?.since, requestedAt);
});

test('legacy reopened reviews use the reopen update time', t => {
  const f = fixture(t);
  f.rt.metadata.mutate(d => {
    d.reviews.r = { id: 'r', cellId: 'cell', workBeadId: 'work', state: 'in_review', round: 2, createdAt: f.now() - 4 * 60 * MIN, updatedAt: f.now() };
  });
  assert.deepEqual(f.flags(), []);
  f.advance(60 * MIN);
  assert.equal(f.flags().find(x => x.kind === 'stuck_review')?.age_ms, 60 * MIN);
});

for (const outcome of ['aborted', 'error']) {
  test(`a worker's ${outcome} turn flags immediately and receipts survive a watchdog restart`, async t => {
    const f = fixture(t);
    Object.assign(f.sessions.worker, { status: 'idle', managed: false, lastTurn: { outcome, at: f.now(), ...(outcome === 'error' ? { errorKind: 'provider_failure' } : {}) } });
    const [flag] = f.flags();
    assert.equal(flag?.kind, outcome === 'aborted' ? 'aborted_turn' : 'errored_turn');
    assert.equal(flag.bead_id, 'work'); assert.equal(flag.session_id, 'worker');
    assert.equal(flag.age_ms, 0); assert.match(flag.reason, new RegExp(outcome));
    if (outcome === 'error') assert.match(flag.reason, /provider_failure/);
    await f.watchdog.run();
    assert.equal(f.sent.length, 1); assert.match(f.sent[0].text, new RegExp(flag.kind));
    const restarted = createWatchdog({ runtime: f.rt, host: f.host, now: f.now });
    f.advance(MIN); await restarted.run(); assert.equal(f.sent.length, 1);
    f.sessions.worker.lastTurn = null; await restarted.run();
    assert.deepEqual(f.rt.metadata.cell('cell').watchdogFlags, {});
    f.sessions.worker.lastTurn = { outcome, at: f.now() };
    await restarted.run(); assert.equal(f.sent.length, 2);
  });
}

test('last-turn flags clear on later progress or worker mail and tolerate older hosts', t => {
  const f = fixture(t); f.sessions.worker.status = 'idle';
  assert.deepEqual(f.flags(), []);
  for (const lastTurn of [null, { outcome: 'ok', at: f.now() }]) {
    f.sessions.worker.lastTurn = lastTurn; assert.deepEqual(f.flags(), []);
  }
  f.sessions.worker.lastTurn = { outcome: 'aborted', at: f.now() };
  assert.equal(f.flags()[0]?.kind, 'aborted_turn');
  f.advance(1);
  f.sessions.worker.lastActivity = f.now(); assert.equal(f.flags()[0]?.kind, 'aborted_turn');
  f.beads.work.updatedAt = f.now(); assert.deepEqual(f.flags(), []);
  f.beads.work.updatedAt--;
  f.host.mail = { list: id => id === 'queen' ? [{ from: 'worker', at: f.now() }] : [] };
  assert.deepEqual(f.flags(), []);
});

for (const outcome of ['aborted', 'error']) {
  test(`${outcome} detection ignores trailing host activity and its persisted watermark`, async t => {
    const f = fixture(t);
    const at = f.now();
    f.advance(outcome === 'aborted' ? 1 : 5 * MIN);
    Object.assign(f.sessions.worker, { status: 'idle', lastTurn: { outcome, at }, lastActivity: f.now(), createdAt: f.now(), relaunchedAt: f.now() });
    const kind = outcome === 'aborted' ? 'aborted_turn' : 'errored_turn';
    assert.equal(f.flags()[0]?.kind, kind);
    await f.watchdog.run();
    assert.ok(f.rt.metadata.read().workerActivity.worker > at);
    assert.equal(f.flags()[0]?.kind, kind);
    await createWatchdog({ runtime: f.rt, host: f.host, now: f.now }).run();
    assert.equal(f.sent.length, 1);
  });
}

for (const source of ['mail', 'op', 'evidence', 'bead']) {
  test(`later ${source} observed by Hive suppresses an interrupted turn`, t => {
    const f = fixture(t);
    Object.assign(f.sessions.worker, { status: 'idle', lastTurn: { outcome: 'aborted', at: f.now() } });
    f.advance(1);
    if (source === 'mail') f.host.mail = { list: id => id === 'queen' ? [{ from: 'worker', at: f.now() }] : [] };
    if (source === 'op') f.rt.metadata.mutate(d => { d.operations.update = { actor: 'aw:worker', state: 'applied', beadIds: ['work'], updatedAt: f.now() }; });
    if (source === 'evidence') f.beads.work.evidence = [{ by: 'aw:worker', at: f.now(), label: 'Progress' }];
    if (source === 'bead') f.beads.work.updatedAt = f.now();
    assert.deepEqual(f.flags(), []);
  });
}

test('last-turn flags respect waits, requests, reviews, background shells and archived sessions', t => {
  const f = fixture(t);
  Object.assign(f.sessions.worker, { status: 'idle', lastTurn: { outcome: 'aborted', at: f.now() } });
  for (const patch of [{ waitingFor: 'Awaiting merge' }, { status: 'blocked', resume: { reviewAt: '2099-01-01' } }, { status: 'deferred', resume: { reviewAt: '2099-01-01' } }, { status: 'closed' }, { summary: 'Implementation is done.' }]) {
    const prior = { ...f.beads.work };
    Object.assign(f.beads.work, patch); assert.deepEqual(f.flags(), []);
    f.beads.work = prior;
  }
  for (const field of ['hasBackgroundShell', 'archived']) {
    f.sessions.worker[field] = true; assert.deepEqual(f.flags(), []); delete f.sessions.worker[field];
  }
  f.rt.snapshots.graph.edges.push({ dependent: 'work', prerequisite: 'root', blocking: true });
  assert.deepEqual(f.flags(), []); f.rt.snapshots.graph.edges = [];
  f.rt.metadata.mutate(d => { d.requests.r = { state: 'open', cellId: 'cell', requesterSessionId: 'worker' }; });
  assert.deepEqual(f.flags(), []);
  f.rt.metadata.mutate(d => { d.requests.r.state = 'answered'; d.reviews.r = { state: 'in_review', cellId: 'cell', workBeadId: 'work', createdAt: f.now() }; });
  assert.deepEqual(f.flags(), []);
});

test('idle workers, exited and errored claims flag; handoffs suppress idle only', t => {
  const f = fixture(t);
  f.sessions.worker.status = 'idle';
  f.advance(30 * MIN - 1); assert.deepEqual(f.flags(), []);
  f.advance(1); assert.equal(f.flags()[0].kind, 'stalled_worker');
  f.sessions.worker.status = 'working'; assert.deepEqual(f.flags(), []);
  f.sessions.worker.status = 'idle';
  for (const status of ['deferred']) { f.beads.work.status = status; f.beads.work.resume = { reviewAt: '2099-01-01' }; f.beads.work.waitingFor = 'prerequisite'; assert.deepEqual(f.flags(), []); }
  f.beads.work.status = 'in_progress'; f.beads.work.waitingFor = 'Waiting for merge'; assert.deepEqual(f.flags(), []);
  for (const status of ['exited', 'error']) { f.sessions.worker.status = status; assert.equal(f.flags()[0].kind, 'stalled_worker'); }
  f.beads.work.status = 'closed'; assert.deepEqual(f.flags(), []);
});

test('open input and review suppress idle; approval grants a bounded grace', t => {
  const f = fixture(t); f.sessions.worker.status = 'idle'; f.advance(90 * MIN);
  f.rt.metadata.mutate(d => { d.requests.r = { state: 'open', cellId: 'cell', requesterSessionId: 'worker' }; });
  assert.deepEqual(f.flags(), []);
  f.rt.metadata.mutate(d => { d.requests.r.state = 'answered'; d.reviews.r = { id: 'r', state: 'in_review', cellId: 'cell', workBeadId: 'work', createdAt: f.now() }; });
  assert.deepEqual(f.flags(), []);
  f.rt.metadata.mutate(d => { Object.assign(d.reviews.r, { state: 'approved', completedAt: f.now() }); });
  f.advance(30 * MIN - 1); assert.deepEqual(f.flags(), []);
  f.advance(1); assert.equal(f.flags()[0].kind, 'stalled_worker');
  f.sessions.worker.lastActivity = f.now(); assert.deepEqual(f.flags(), []);
});

test('one durable wake per flag state; clearing allows a fresh episode; queen changes get current flags', async t => {
  const f = fixture(t); f.sessions.worker.status = 'idle'; f.advance(30 * MIN);
  await Promise.all([f.watchdog.run(), f.watchdog.run()]); assert.equal(f.sent.length, 1);
  const version = f.rt.metadata.version;
  f.advance(MIN); await f.watchdog.run(); assert.equal(f.sent.length, 1); assert.equal(f.rt.metadata.version, version);
  const restarted = createWatchdog({ runtime: f.rt, host: f.host, now: f.now });
  await restarted.run(); assert.equal(f.sent.length, 1);
  f.sessions.worker.status = 'working'; await restarted.run();
  assert.deepEqual(f.rt.metadata.cell('cell').watchdogFlags, {});
  f.sessions.worker.status = 'idle'; await restarted.run(); assert.equal(f.sent.length, 2);
  f.sessions.otherQueen = {};
  f.rt.metadata.mutate(d => { d.cells.cell.queenSessionId = 'otherQueen'; });
  await restarted.run(); assert.equal(f.sent.length, 3); assert.equal(f.sent[2].id, 'otherQueen');
  f.sessions.worker.status = 'error'; await restarted.run(); assert.equal(f.sent.length, 4);
});

test('quiet hives and stopped runtimes never send, snapshot failures preserve receipts and warn', async t => {
  const f = fixture(t); await f.watchdog.run(); assert.equal(f.sent.length, 0);
  f.sessions.worker.status = 'exited'; await f.watchdog.run(); assert.equal(f.sent.length, 1);
  const previous = structuredClone(f.rt.metadata.cell('cell').watchdogFlags);
  f.rt.snapshots.current.error = 'unavailable'; f.sessions.worker.status = 'working'; await f.watchdog.run();
  for (const [id, flag] of Object.entries(previous)) assert.deepEqual(f.rt.metadata.cell('cell').watchdogFlags[id], flag);
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].text, /monitoring_unavailable/);
  f.rt.snapshots.current.error = null;
  f.rt.metadata.mutate(d => { d.cells.cell.enabled = false; }); await f.watchdog.run(); assert.deepEqual(f.flags(), []);
  f.rt.metadata.mutate(d => { d.cells.cell.enabled = true; d.cells.cell.snapshot = {}; }); await f.watchdog.run(); assert.deepEqual(f.flags(), []);
  f.watchdog.stop(); f.rt.metadata.lifetime.stop(); await f.watchdog.run(); assert.equal(f.sent.length, 2);
});

test('per-hive thresholds are validated, persisted and affect only that hive', t => {
  const f = fixture(t); f.sessions.worker.status = 'idle'; f.advance(MIN);
  setWatchdogSettings(f.rt, { cellId: 'cell', settings: { idleMinutes: 1, reviewMinutes: 2, messageMinutes: 3, waitHours: 4 } });
  assert.equal(f.flags()[0].kind, 'stalled_worker');
  assert.equal(f.rt.metadata.cell('cell').watchdogSettings.waitHours, 4);
  for (const settings of [{ workerMinutes: 0 }, { waitHours: -1 }, { reviewMinutes: NaN }, { messageMinutes: '1' }, { other: 1 }]) {
    assert.throws(() => setWatchdogSettings(f.rt, { cellId: 'cell', settings }));
  }
});

test('runtime sweep checks watchdog without any queen schedule', async () => {
  const { createManifest } = await import('../server/manifest.js');
  const calls = [];
  const rt = { metadata: { error: null, read: () => ({ cells: {} }) }, beads: { status: { state: 'ready' } }, snapshots: { hierarchyCurrent: false, maybeRefresh() { calls.push('refresh'); } }, async recover() { calls.push('recover'); }, watchdog: { async run() { calls.push('watchdog'); } } };
  await createManifest({ dir: '.' }).sweeps.find(s => s.id === 'refresh').run({ host: { stores: { hive: rt } } });
  assert.ok(calls.includes('watchdog'));
});

test('settings handler persists validated thresholds and refuses snapshots', async t => {
  const { configHandlers } = await import('../server/handlers.js');
  const f = fixture(t), replies = [];
  const handler = configHandlers.find(h => h.type === 'hive-watchdog-settings');
  assert.ok(handler);
  await handler.handler({ cellId: 'cell', settings: { workerMinutes: 5 } }, f.host, r => replies.push(r));
  assert.equal(replies.at(-1).ok, true); assert.equal(f.rt.metadata.cell('cell').watchdogSettings.workerMinutes, 5);
  f.rt.metadata.mutate(d => { d.cells.cell.snapshot = {}; });
  await handler.handler({ cellId: 'cell', settings: { workerMinutes: 6 } }, f.host, r => replies.push(r));
  assert.equal(replies.at(-1).ok, false); assert.equal(f.rt.metadata.cell('cell').watchdogSettings.workerMinutes, 5);
});

test('hive_context exposes current flags with the per-hive thresholds', async t => {
  const { buildContext } = await import('./helpers/tools.mjs');
  const f = fixture(t), queen = '11111111-1111-4111-8111-111111111111';
  f.sessions[queen] = { sessionId: queen, taskId: 'task' };
  f.host.tasks = { get: () => ({ name: 'Synthetic task' }), forSession: () => ({ taskId: 'task' }) };
  f.host.sessions.forTask = () => [];
  f.rt.metadata.mutate(d => { Object.assign(d.cells.cell, { queenSessionId: queen, taskId: 'task' }); });
  f.rt.snapshots.refresh = async () => f.rt.snapshots.current;
  for (const bead of Object.values(f.beads)) bead.evidence = [];
  f.sessions.worker.status = 'exited';
  const context = await buildContext(f.rt, f.host, { sessionId: queen, role: 'queen', cell: f.rt.metadata.cell('cell') });
  assert.equal(context.attention.watchdog[0].bead_id, 'work');
  assert.equal(context.attention.watchdog[0].session_id, 'worker');
  assert.equal(context.cell.watchdog_settings.workerMinutes, 30);
});

test('failed and uncertain delivery are attempted once and persisted across restart', async t => {
  for (const mode of ['error', 'unknown']) {
    const f = fixture(t); let attempts = 0;
    f.sessions.worker.status = 'exited';
    f.host.deliver = async () => { attempts++; return mode === 'error' ? { mode: 'error', error: 'failed' } : { outcome: 'unknown' }; };
    await f.watchdog.run(); await f.watchdog.run();
    await createWatchdog({ runtime: f.rt, host: f.host, now: f.now }).run();
    assert.equal(attempts, 1);
    assert.ok(Object.values(f.rt.metadata.cell('cell').watchdogFlags)[0].noticed['queen:0'].state);
  }
});

test('a new activity episode gets a new flag; an available queen receives flags discovered while absent', async t => {
  const f = fixture(t); f.sessions.worker.status = 'idle'; f.advance(30 * MIN);
  delete f.sessions.queen; await f.watchdog.run(); assert.equal(f.sent.length, 0);
  f.sessions.queen = {}; await f.watchdog.run(); assert.equal(f.sent.length, 1);
  f.sessions.worker.lastActivity = f.now(); await f.watchdog.run(); assert.deepEqual(f.flags(), []);
  f.advance(30 * MIN); await f.watchdog.run(); assert.equal(f.sent.length, 2);
});

test('all thresholds are hive-specific and review/message/wait clear before their next episode', async t => {
  const f = fixture(t);
  f.rt.metadata.mutate(d => {
    d.cells.other = { id: 'other', rootBeadId: 'root', enabled: true };
    d.reviews.r = { id: 'r', cellId: 'cell', workBeadId: 'work', state: 'requested', createdAt: f.now() };
    d.conversation.cell = [{ id: 'm', author: 'human', at: f.now(), response: { required: true } }];
  });
  f.beads.work.status = 'deferred'; f.beads.work.resume = { reviewAt: '2099-01-01' }; f.beads.work.waitingFor = 'Awaiting prerequisite';
  setWatchdogSettings(f.rt, { cellId: 'cell', settings: { workerMinutes: 1, reviewMinutes: 1, messageMinutes: 1, waitHours: 1 / 60 } });
  f.advance(MIN - 1); assert.deepEqual(f.flags(), []);
  f.advance(1); assert.equal(f.flags().length, 3);
  assert.deepEqual(collectWatchdog(f.rt, f.host, f.rt.metadata.cell('other'), f.now()), []);
  await f.watchdog.run(); assert.equal(f.sent.length, 1);
  await f.watchdog.run(); assert.equal(f.sent.length, 1);
  f.beads.work.updatedAt = f.now();
  f.beads.work.waitingFor = 'Awaiting another prerequisite';
  f.rt.metadata.mutate(d => { d.reviews.r.state = 'cancelled'; d.conversation.cell[0].response.required = false; });
  await f.watchdog.run(); assert.deepEqual(f.flags(), []);
  f.advance(MIN); await f.watchdog.run(); assert.equal(f.sent.length, 2);
});

test('retiring during delivery stops later wakes and does not write a retired store', async t => {
  const f = fixture(t); f.sessions.worker.status = 'exited';
  f.rt.metadata.mutate(d => { d.conversation.cell = [{ id: 'm', author: 'human', at: f.now() - 31 * MIN, response: { required: true } }]; });
  let count = 0;
  f.host.deliver = async () => { count++; f.rt.metadata.lifetime.stop(); return { mode: 'live' }; };
  await f.watchdog.run(); assert.equal(count, 1);
  assert.equal(Object.values(f.rt.metadata.cell('cell').watchdogFlags).filter(flag => Object.keys(flag.noticed).length).length, 2);
});

test('notification dedup survives reloading metadata from disk', async t => {
  const { MetadataStore } = await import('../server/metadata-store.js');
  const f = fixture(t); f.sessions.worker.status = 'exited'; await f.watchdog.run();
  const metadata = new MetadataStore({ file: f.rt.metadata.file });
  const rt = { metadata, snapshots: f.rt.snapshots, beads: f.rt.beads, log() {}, changed() {} };
  const host = { ...f.host, stores: { hive: rt } };
  metadata.lifetime.attach(rt, host);
  await createWatchdog({ runtime: rt, host, now: f.now }).run();
  assert.equal(f.sent.length, 1);
});

test('backend failures warn while metadata failures and unsettled hierarchy preserve receipts', async t => {
  const f = fixture(t); f.sessions.worker.status = 'exited'; await f.watchdog.run();
  f.sessions.worker.status = 'working';
  for (const unavailable of ['hierarchy', 'backend', 'metadata']) {
    if (unavailable === 'hierarchy') f.rt.snapshots.hierarchyCurrent = false;
    if (unavailable === 'backend') f.rt.beads.status.state = 'error';
    if (unavailable === 'metadata') f.rt.metadata.error = 'unreadable';
    await f.watchdog.run();
    assert.ok(Object.values(f.rt.metadata.cell('cell').watchdogFlags).some(flag => flag.kind === 'stalled_worker'));
    assert.equal(f.sent.length, unavailable === 'hierarchy' ? 1 : 2);
    f.rt.snapshots.hierarchyCurrent = true; f.rt.beads.status.state = 'ready'; f.rt.metadata.error = null;
  }
  await f.watchdog.run(); assert.deepEqual(f.rt.metadata.cell('cell').watchdogFlags, {}); assert.equal(f.sent.length, 2);
});

test('touching an exited or errored claim does not repeat its unchanged state', async t => {
  const f = fixture(t); f.sessions.worker.status = 'exited'; await f.watchdog.run();
  f.advance(MIN); f.beads.work.updatedAt = f.now(); await f.watchdog.run(); assert.equal(f.sent.length, 1);
  assert.equal(f.flags()[0].age_ms, MIN);
  f.sessions.worker.lastActivity = f.now(); await f.watchdog.run(); assert.equal(f.sent.length, 1);
  f.sessions.worker.status = 'error'; await f.watchdog.run(); assert.equal(f.sent.length, 2);
  f.advance(MIN); f.beads.work.updatedAt = f.now(); await f.watchdog.run(); assert.equal(f.sent.length, 2);
});

test('large conversations and requests are traversed once rather than once per bead', t => {
  const f = fixture(t); let reads = 0;
  f.rt.metadata.mutate(d => {
    for (let i = 0; i < 100; i++) d.requests[`req${i}`] = { state: 'open', cellId: 'cell', requesterSessionId: `other${i}` };
    d.conversation.cell = Array.from({ length: 100 }, (_, i) => ({ id: `msg${i}`, author: 'session', at: f.now() }));
  });
  const requests = f.rt.metadata.read().requests;
  for (const key of Object.keys(requests)) {
    const value = requests[key]; Object.defineProperty(requests, key, { enumerable: true, get() { reads++; return value; } });
  }
  f.sessions.worker.status = 'idle'; f.advance(30 * MIN);
  for (let i = 0; i < 100; i++) f.beads[`work${i}`] = { ...f.beads.work, id: `work${i}` };
  assert.equal(f.flags().length, 101);
  assert.ok(reads <= 200, `request visits: ${reads}`);
});

test('backlogs and queen replacement send one readable digest with a receipt per item', async t => {
  const f = fixture(t);
  for (let i = 0; i < 50; i++) f.beads[`wait${i}`] = { id: `wait${i}`, parentId: 'ws', status: 'deferred', resume: { reviewAt: '2099-01-01' }, waitingFor: 'dependency', updatedAt: f.now() - 25 * 3600000 };
  await f.watchdog.run(); assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /50/); assert.match(f.sent[0].text, /stale_wait/); assert.match(f.sent[0].text, /full list/i);
  assert.ok(f.sent[0].text.length < 4000);
  assert.equal(Object.values(f.rt.metadata.cell('cell').watchdogFlags).filter(flag => flag.noticed['queen:0']).length, 50);
  await f.watchdog.run(); assert.equal(f.sent.length, 1);
  f.rt.metadata.mutate(d => { d.cells.cell.queenGeneration = 1; });
  await f.watchdog.run(); assert.equal(f.sent.length, 2);
  assert.equal(Object.values(f.rt.metadata.cell('cell').watchdogFlags).filter(flag => flag.noticed['queen:1']).length, 50);
});

test('a pass groups multiple hives for one queen and caps other queen deliveries', async t => {
  const f = fixture(t); f.sessions.worker.status = 'exited';
  f.rt.metadata.mutate(d => {
    for (let i = 0; i < 25; i++) d.cells[`cell${i}`] = { ...d.cells.cell, id: `cell${i}`, queenSessionId: i < 2 ? 'queen' : `queen${i}` };
  });
  for (let i = 2; i < 25; i++) f.sessions[`queen${i}`] = {};
  await f.watchdog.run(); assert.ok(f.sent.length <= 10); assert.equal(f.sent.filter(m => m.id === 'queen').length, 1);
  assert.equal(Object.values(f.rt.metadata.read().cells).filter(c => Object.keys(c.watchdogFlags || {}).length).length, 26);
  await f.watchdog.run(); await f.watchdog.run(); assert.equal(f.sent.length, 24);
});

test('a hung delivery times out while all cells still flag and later clear', async t => {
  const f = fixture(t); f.sessions.worker.status = 'exited';
  f.rt.metadata.mutate(d => { d.cells.second = { ...d.cells.cell, id: 'second' }; });
  let timeout;
  f.host.deliver = () => new Promise(() => {});
  const watchdog = createWatchdog({ runtime: f.rt, host: f.host, now: f.now, setTimer: fn => { timeout = fn; return 1; }, clearTimer() {} });
  const pass = watchdog.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(Object.keys(f.rt.metadata.cell('second').watchdogFlags || {}).length);
  assert.equal(typeof timeout, 'function'); timeout(); await pass;
  for (const cell of f.rt.metadata.cells()) assert.equal(Object.values(cell.watchdogFlags)[0].noticed['queen:0'].state, 'uncertain');
  f.sessions.worker.status = 'working'; await watchdog.run();
  for (const cell of f.rt.metadata.cells()) assert.deepEqual(cell.watchdogFlags, {});
});

test('queen-owned claims are checked; archived and unknown claimants flag as untracked work', t => {
  const f = fixture(t);
  f.beads.work.ownerSessionId = 'queen'; f.sessions.queen = { status: 'idle', lastActivity: f.now() }; f.advance(30 * MIN);
  assert.equal(f.flags()[0].session_id, 'queen');
  f.sessions.queen.archived = true; assert.deepEqual(f.flags().map(x => x.kind), ['untracked_work']);
  delete f.sessions.queen; assert.deepEqual(f.flags().map(x => x.kind), ['untracked_work']);
});

test('watchdog attention and digest carry available session links and omit dead links', async t => {
  const f = fixture(t);
  f.sessions.worker.status = 'exited';
  assert.equal(f.flags()[0].session_link, '#session=worker');
  await f.watchdog.run();
  assert.match(f.sent[0].text, /\[Open session\]\(#session=worker\)/);
  f.sessions.reviewer = {};
  f.rt.metadata.mutate(d => { d.reviews.r = { id: 'r', cellId: 'cell', workBeadId: 'work', reviewerSessionId: 'reviewer', state: 'requested', createdAt: f.now() }; });
  f.advance(240 * MIN);
  assert.equal(f.flags().find(x => x.kind === 'stuck_review').session_link, '#session=reviewer');
  f.sessions.reviewer.archived = true;
  assert.equal(f.flags().find(x => x.kind === 'stuck_review').session_link, null);
  delete f.sessions.reviewer;
  assert.equal(f.flags().find(x => x.kind === 'stuck_review').session_link, null);
});

test('restored holder mailing the queen after its turn gets a fresh idle interval', async t => {
  const f = fixture(t);
  f.sessions.worker.status = 'idle';
  f.sessions.worker.dormant = true;
  f.advance(30 * MIN);
  await f.watchdog.run();
  assert.equal(f.sent.length, 1);
  const mail = [];
  f.host.sessions.list = () => Object.entries(f.sessions).map(([sessionId, s]) => ({ sessionId, ...s }));
  f.host.mail = { list: id => id === 'queen' ? mail : [] };
  f.sessions.worker.dormant = false;
  f.sessions.worker.status = 'working';
  f.advance(MIN);
  mail.push({ from: 'worker', at: f.now(), state: 'read' });
  f.sessions.worker.status = 'idle';
  await f.watchdog.run();
  assert.deepEqual(f.flags(), []);
  assert.equal(f.sent.length, 1);
  mail.length = 0;
  f.advance(30 * MIN - 1);
  assert.deepEqual(f.flags(), []);
  f.advance(1);
  await f.watchdog.run();
  assert.equal(f.sent.length, 2);
  assert.equal(f.flags()[0].age_ms, 30 * MIN);
});

for (const source of ['evidence', 'operation']) test(`holder ${source} resets idle age despite an old bead snapshot`, t => {
  const f = fixture(t);
  f.sessions.worker.status = 'idle';
  f.advance(40 * MIN);
  if (source === 'evidence') f.beads.work.evidence = [{ by: 'aw:worker', at: new Date(f.now()).toISOString(), label: 'Validation' }];
  else f.rt.metadata.mutate(d => {
    d.operations.update = { kind: 'update-bead', state: 'applied', actor: 'aw:worker', beadIds: ['work'], updatedAt: f.now() };
  });
  assert.deepEqual(f.flags(), []);
  f.advance(30 * MIN);
  assert.equal(f.flags()[0].age_ms, 30 * MIN);
});

test('activity from other sessions and failed holder updates do not renew a claim', t => {
  const f = fixture(t);
  f.sessions.worker.status = 'idle';
  f.advance(40 * MIN);
  f.host.sessions.list = () => [{ sessionId: 'outsider' }];
  f.host.mail = { list: () => [{ from: 'queen', at: f.now() }] };
  f.beads.work.evidence = [{ by: 'aw:queen', at: f.now(), label: 'Queen note' }];
  f.rt.metadata.mutate(d => {
    d.operations.other = { actor: 'aw:queen', state: 'applied', beadIds: ['work'], updatedAt: f.now() };
    d.operations.failed = { actor: 'aw:worker', state: 'error', beadIds: ['work'], updatedAt: f.now() };
  });
  assert.equal(f.flags()[0].age_ms, 40 * MIN);
});

test('mail activity survives metadata reload and covers recipients outside the hive', async t => {
  const { MetadataStore } = await import('../server/metadata-store.js');
  const f = fixture(t);
  f.sessions.worker.status = 'idle';
  f.advance(40 * MIN);
  f.host.sessions.list = () => [{ sessionId: 'outside' }];
  f.host.mail = { list: id => id === 'outside' ? [{ from: 'worker', at: f.now() }] : [] };
  await f.watchdog.run();
  assert.deepEqual(f.flags(), []);
  f.rt.metadata.flush();
  f.rt.metadata = new MetadataStore({ file: f.rt.metadata.file });
  f.rt.metadata.lifetime.attach(f.rt, f.host);
  f.host.mail.list = () => [];
  f.advance(30 * MIN - 1);
  assert.deepEqual(f.flags(), []);
  f.advance(1);
  assert.equal(f.flags()[0].age_ms, 30 * MIN);
});

test('idle grace starts at the latest session, restore, bead or holder signal', t => {
  for (const source of ['lastActivity', 'relaunchedAt', 'updatedAt', 'mail']) {
    const f = fixture(t);
    f.sessions.worker.status = 'idle';
    f.advance(40 * MIN);
    if (source === 'updatedAt') f.beads.work.updatedAt = new Date(f.now()).toISOString();
    else if (source === 'mail') {
      const at = f.now();
      f.host.mail = { list: id => id === 'queen' ? [{ from: 'worker', at }] : [] };
    }
    else f.sessions.worker[source] = f.now();
    assert.deepEqual(f.flags(), [], source);
    f.advance(30 * MIN);
    assert.equal(f.flags()[0].age_ms, 30 * MIN, source);
  }
});
test('open PR linked to a closed-bead session flags and notifies until the link is removed', async t => {
  const f = fixture(t), url = 'https://github.com/example/repo/pull/42';
  let links = [{ type: 'pr', url }];
  f.host.links = { get: () => links };
  f.rt.metadata.mutate(d => {
    d.bindings.cell = [{ sessionId: 'worker', beadId: 'work', active: true }];
    d.prLabels[url] = { url, state: 'OPEN', stateCheckedAt: f.now() + 1 };
  });
  f.beads.work.status = 'closed';
  const flag = f.flags().find(x => x.kind === 'closed_bead_pr');
  assert.ok(flag);
  assert.equal(flag.bead_id, 'work'); assert.equal(flag.session_id, 'worker'); assert.equal(flag.pr_url, url);
  await f.watchdog.run(); await f.watchdog.run();
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0].text.includes(url));
  links = []; await f.watchdog.run(); assert.deepEqual(f.flags(), []);
  links = [{ type: 'pr', url }];
  for (const state of ['MERGED', 'CLOSED', null]) {
    f.rt.metadata.mutate(d => { d.prLabels[url].state = state; });
    assert.deepEqual(f.flags(), []);
  }
});

test('closed-bead PR flags require a current binding, live card, actual link and matching cell', t => {
  const f = fixture(t), url = 'https://github.com/example/repo/pull/42';
  f.beads.work.status = 'closed';
  f.host.links = { get: () => [{ type: 'pr', url }] };
  f.rt.metadata.mutate(d => {
    d.bindings.cell = [{ sessionId: 'worker', beadId: 'work', active: true }];
    d.prLabels[url] = { url, state: 'OPEN', stateCheckedAt: f.now() + 1 };
    d.cells.other = { id: 'other', enabled: true, rootBeadId: 'other-root' };
  });
  f.beads['other-root'] = { id: 'other-root', status: 'open' };
  assert.equal(f.flags().length, 1);
  assert.deepEqual(collectWatchdog(f.rt, f.host, f.rt.metadata.cell('other'), f.now()), []);
  f.sessions.worker.archived = true; assert.deepEqual(f.flags(), []);
  f.sessions.worker.archived = false;
  f.rt.metadata.mutate(d => { d.bindings.cell[0].active = false; }); assert.deepEqual(f.flags(), []);
  f.rt.metadata.mutate(d => { d.bindings.cell[0].active = true; });
  f.host.links.get = () => [{ type: 'jira', url }]; assert.deepEqual(f.flags(), []);
});


test('stalled flags persist a toast episode across restarts and renew after recovery', async t => {
  const f = fixture(t);
  f.sessions.worker.status = 'idle'; f.advance(30 * MIN);
  await f.watchdog.run();
  const first = Object.values(f.rt.metadata.cell('cell').watchdogFlags)[0];
  assert.equal(first.episodeAt, f.now());
  f.advance(MIN);
  await createWatchdog({ runtime: f.rt, host: f.host, now: f.now }).run();
  assert.equal(Object.values(f.rt.metadata.cell('cell').watchdogFlags)[0].episodeAt, first.episodeAt);
  f.sessions.worker.status = 'working'; await f.watchdog.run();
  f.sessions.worker.status = 'idle'; await f.watchdog.run();
  assert.notEqual(Object.values(f.rt.metadata.cell('cell').watchdogFlags)[0].episodeAt, first.episodeAt);
});

for (const terminal of ['MERGED', 'CLOSED']) {
  test(`closed-bead PR attention waits for confirmation and clears on ${terminal}`, t => {
    const f = fixture(t), url = 'https://github.com/example/repo/pull/42';
    f.host.links = { get: () => [{ type: 'pr', url }] };
    f.rt.metadata.mutate(d => {
      d.bindings.cell = [{ sessionId: 'worker', beadId: 'work', active: true }];
      d.prLabels[url] = { url, state: 'OPEN', stateCheckedAt: f.now() - 1 };
    });
    f.beads.work.status = 'closed';
    f.beads.work.closedAt = f.now();
    assert.deepEqual(f.flags(), [], 'cached OPEN before closure is not confirmation');
    f.rt.metadata.mutate(d => { d.prLabels[url].stateCheckedAt = f.now() + 1; });
    assert.equal(f.flags().filter(x => x.kind === 'closed_bead_pr').length, 1, 'confirmed still-open PR is flagged');
    f.rt.metadata.mutate(d => { d.prLabels[url].observationError = { message: 'offline' }; });
    assert.deepEqual(f.flags(), [], 'failed refresh cannot confirm current OPEN');
    f.rt.metadata.mutate(d => { Object.assign(d.prLabels[url], { state: terminal, observationError: null }); });
    assert.deepEqual(f.flags(), [], 'known merge/close clears stale attention');
  });
  test(`a PR observed ${terminal} before bead closure never raises closed-bead attention`, t => {
    const f = fixture(t), url = 'https://github.com/example/repo/pull/42';
    f.host.links = { get: () => [{ type: 'pr', url }] };
    f.rt.metadata.mutate(d => {
      d.bindings.cell = [{ sessionId: 'worker', beadId: 'work', active: true }];
      d.prLabels[url] = { url, state: terminal, stateCheckedAt: f.now() - 1 };
    });
    f.beads.work.status = 'closed';
    f.beads.work.closedAt = f.now();
    assert.deepEqual(f.flags(), []);
  });
}

test('repository label configuration attention is shown once until recovery', async t => {
  const f = fixture(t), url = 'https://github.com/example/repo/pull/42';
  f.rt.metadata.mutate(d => {
    d.prLabels[url] = { url, cellIds: ['cell'], status: 'pending' };
    d.prLabelRepos = { 'example/repo': { message: 'Label permission denied', at: f.now(), retryAt: f.now() + 900000 } };
  });
  assert.equal(f.flags().filter(flag => flag.kind === 'pr_label_configuration').length, 1);
  await f.watchdog.run(); await f.watchdog.run();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /permission denied/);
  f.rt.metadata.mutate(d => { d.prLabels[url].status = 'unlabelled'; });
  assert.deepEqual(f.flags(), [], 'no pending label work means no configuration attention');
  f.rt.metadata.mutate(d => { d.prLabels[url].status = 'pending'; });
  assert.equal(f.flags().filter(flag => flag.kind === 'pr_label_configuration').length, 1);
  f.rt.metadata.mutate(d => { delete d.prLabelRepos['example/repo']; });
  assert.deepEqual(f.flags(), []);
});

test('snapshot failure replaces stale CI attention and still notifies the queen', async t => {
  const f = fixture(t);
  const url = 'https://github.com/example/repo/pull/7';
  const head = 'a'.repeat(40);
  let observed = { url, nodeId: 'PR_7', state: 'open', headSha: head, fetchedAt: new Date(f.now() - 4 * 60000).toISOString(), statusCheckRollup: [] };
  f.host.links = { prObservation: () => observed };
  f.rt.metadata.mutate(d => { d.ciWaits.work = { id: 'wait_7', beadId: 'work', cellId: 'cell', sessionId: 'worker', url, nodeId: 'PR_7', headSha: head, state: 'pending', target: 'checks', desiredOutcome: 'success', createdAt: f.now(), deadline: f.now() + 3600000 }; });
  await f.watchdog.run();
  assert.match(f.rt.metadata.cell('cell').watchdogFlags[JSON.stringify(['ci_wait_unavailable', 'work', 'wait_7'])].reason, /Shared PR observation is stale/);
  f.rt.snapshots.current.error = 'Reading the Beads store timed out.';
  observed = { ...observed, fetchedAt: new Date(f.now()).toISOString() };
  await f.watchdog.run();
  const flag = Object.values(f.rt.metadata.cell('cell').watchdogFlags).find(x => x.kind === 'ci_wait_unavailable');
  assert.match(flag.reason, /Beads.*timed out/i);
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].text, /monitoring_unavailable/);
  assert.equal(f.rt.metadata.read().ciWaits.work.state, 'pending');
  f.rt.snapshots.current.error = null;
  await f.watchdog.run();
  assert.deepEqual(f.rt.metadata.cell('cell').watchdogFlags, {});
});

test('a failed graph read cannot silence monitoring when no CI wait exists', async t => {
  const f = fixture(t);
  f.rt.snapshots.current.error = 'Reading the Beads store timed out.';
  f.advance(60 * 60000);
  await f.watchdog.run();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /monitoring_unavailable/);
  assert.deepEqual(Object.values(f.rt.metadata.cell('cell').watchdogFlags).map(x => x.kind), ['monitoring_unavailable']);
  await f.watchdog.run();
  assert.equal(f.sent.length, 1);
});


test('unavailable observation age measures each episode rather than the CI wait age', async t => {
  const f = fixture(t);
  const url = 'https://github.com/example/repo/pull/7';
  const head = 'a'.repeat(40);
  let observed = null;
  f.host.links = { prObservation: () => observed };
  f.rt.metadata.mutate(d => { d.ciWaits.work = { id: 'wait_7', beadId: 'work', cellId: 'cell', sessionId: 'worker', url, headSha: head, state: 'pending', target: 'checks', desiredOutcome: 'success', createdAt: f.now() - 3 * 3600000, deadline: f.now() + 3600000 }; });
  await f.watchdog.run();
  assert.equal(f.flags().find(x => x.kind === 'ci_wait_unavailable').age_ms, 0);
  f.advance(MIN);
  assert.equal(f.flags().find(x => x.kind === 'ci_wait_unavailable').age_ms, MIN);
  observed = { url, nodeId: 'PR_7', state: 'open', headSha: head, fetchedAt: new Date(f.now()).toISOString(), statusCheckRollup: [] };
  await f.watchdog.run();
  assert.equal(f.flags().some(x => x.kind === 'ci_wait_unavailable'), false);
  f.advance(4 * MIN);
  await createWatchdog({ runtime: f.rt, host: f.host, now: f.now }).run();
  assert.equal(f.flags().find(x => x.kind === 'ci_wait_unavailable').age_ms, 0);
});

test('stale waits notify once across daily timestamp-only updates and watchdog restarts', async t => {
  const f = fixture(t), day = 24 * 60 * MIN;
  f.beads.work.waitingFor = 'Awaiting prerequisite';
  await f.watchdog.run();
  f.advance(day); await f.watchdog.run();
  assert.equal(f.sent.length, 1);
  for (let i = 0; i < 3; i++) {
    f.beads.work.updatedAt = f.now();
    f.beads.work.summary = `Dependency checked ${i}`;
    f.beads.work.nextAction = `Recheck dependency ${i}`;
    await f.watchdog.run();
    f.advance(day);
    await createWatchdog({ runtime: f.rt, host: f.host, now: f.now }).run();
    assert.equal(f.sent.length, 1);
  }
});

for (const [field, value] of [['status', 'open'], ['waitingFor', 'Awaiting another prerequisite'], ['resume', { reviewAt: '2099-01-01' }], ['resume', { afterBead: 'root' }]]) {
  test(`changing ${field} starts a fresh stale-wait episode`, async t => {
    const f = fixture(t), day = 24 * 60 * MIN;
    f.beads.work.waitingFor = 'Awaiting prerequisite';
    await f.watchdog.run();
    f.advance(day); await f.watchdog.run();
    assert.equal(f.sent.length, 1);
    f.beads.work[field] = value;
    f.beads.work.updatedAt = f.now();
    await f.watchdog.run();
    assert.ok(!f.flags().some(flag => flag.kind === 'stale_wait'));
    f.advance(day - 1); await f.watchdog.run(); assert.equal(f.sent.length, 1);
    f.advance(1); await f.watchdog.run(); assert.equal(f.sent.length, 2);
    f.advance(day); await f.watchdog.run(); assert.equal(f.sent.length, 2);
  });
}

test('unrelated edits do not postpone the first stale-wait alert', async t => {
  const f = fixture(t), day = 24 * 60 * MIN;
  f.beads.work.waitingFor = 'Awaiting prerequisite';
  await f.watchdog.run();
  f.advance(day / 2);
  Object.assign(f.beads.work, { updatedAt: f.now(), summary: 'Dependency checked', nextAction: 'Check again' });
  await f.watchdog.run();
  f.advance(day / 2 - 1); await f.watchdog.run(); assert.equal(f.sent.length, 0);
  f.advance(1); await f.watchdog.run(); assert.equal(f.sent.length, 1);
});

for (const source of ['annotation', 'prerequisite']) {
  test(`clearing and restoring a ${source} wait starts a new stale-wait episode`, async t => {
    const f = fixture(t), day = 24 * 60 * MIN;
    const setWait = waiting => {
      if (source === 'annotation') f.beads.work.waitingFor = waiting ? 'Awaiting prerequisite' : '';
      else f.rt.snapshots.graph.edges = waiting ? [{ dependent: 'work', prerequisite: 'root', blocking: true }] : [];
      f.beads.work.updatedAt = f.now();
    };
    setWait(true); await f.watchdog.run();
    f.advance(day); await f.watchdog.run(); assert.equal(f.sent.length, 1);
    setWait(false); await f.watchdog.run();
    assert.ok(!f.flags().some(flag => flag.kind === 'stale_wait'));
    f.advance(MIN); setWait(true); await f.watchdog.run();
    f.advance(day - 1); await f.watchdog.run(); assert.equal(f.sent.length, 1);
    f.advance(1); await f.watchdog.run(); assert.equal(f.sent.length, 2);
  });
}
