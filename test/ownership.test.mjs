import { testAgents } from './helpers/agents.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { beadTile, primaryKind, markWords } from '../public/cell-view.js';
import { hexPath } from '../public/hex-grid.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createBeads, claimBead, finishBead, readyBeads, reconcileForAgent, releaseBead, updateBead, waitingOn } from '../server/ops.js';
import { buildGraph, actorFor } from '../server/bead-model.js';

const raw = (id, parent = 'ws', extra = {}) => ({ id, title: id, status: 'open', assignee: null, metadata: { hive_kind: 'work' }, dependencies: parent ? [{ issue_id: id, depends_on_id: parent, type: 'parent-child' }] : [], ...extra });
function withAttachmentStorage(t, f) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-context-images-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  f.rt.paths = { ...f.rt.paths, root };
  return f;
}
function fixture(limit = 1) {
  let doc = { cells: { cell: { id: 'cell', taskId: 'task', rootBeadId: 'root', enabled: true, queenSessionId: 'queen' }, other: { id: 'other', taskId: 'other-task', rootBeadId: 'other-root', enabled: true, queenSessionId: 'queen2' } }, bindings: {}, operations: {}, launches: {}, workerLaunches: {}, reviews: {}, conversation: {}, threads: {}, inbox: {}, beadLayout: {}, arrangeAspect: {}, workstreamColours: {}, archived: {}, restoreNotices: {}, restoring: {} };
  const live = { root: raw('root', null, { metadata: { hive_kind: 'goal' } }), ws: raw('ws', 'root', { issue_type: 'epic', metadata: { hive_kind: 'workstream' } }), a: raw('a'), b: raw('b'), 'other-root': raw('other-root', null, { metadata: { hive_kind: 'goal' } }), c: raw('c', 'other-ws'), 'other-ws': raw('other-ws', 'other-root', { issue_type: 'epic', metadata: { hive_kind: 'workstream' } }) };
  const board = new Map([['queen', { sessionId: 'queen', taskId: 'task', status: 'working' }], ['queen2', { sessionId: 'queen2', taskId: 'other-task', status: 'working' }]]);
  const graph = () => buildGraph(Object.values(live));
  const rt = {
    metadata: { read: () => doc, cell: (id) => doc.cells[id], cells: () => Object.values(doc.cells), cellForTask: (id) => Object.values(doc.cells).find((c) => c.taskId === id), mutate: (fn) => { const next = structuredClone(doc); const r = fn(next); doc = next; return r; } },
    snapshots: { graph: graph(), current: { error: null, loadedAt: 1 }, refresh: async () => { rt.snapshots.graph = graph(); return rt.snapshots.current; }, ensureFresh: () => rt.snapshots.refresh(), invalidate() {} },
    settings: { get: () => limit }, pendingParticipants: new Map(), changed() {}, log() {},
    beads: {
      status: { state: 'ready' }, loadSnapshot: async () => graph(), show: async (id) => structuredClone(live[id]),
      claim: async (id, who, check) => { check?.({ issues: Object.values(live), errors: [] }); if (live[id].assignee === who) return { already: true }; if (live[id].assignee) throw Object.assign(new Error('already claimed'), { code: 'conflict' }); live[id].assignee = who; live[id].status = 'in_progress'; return { already: false }; },
    },
  };
  const host = { agents: { list: async () => testAgents() }, stores: { hive: rt }, settings: rt.settings, sessions: { get: (id) => board.get(id), forTask: (id) => [...board.values()].filter((s) => s.taskId === id) }, tasks: { get: (id) => ({ taskId: id, name: id }), forSession: (id) => board.get(id) ? { taskId: board.get(id).taskId } : null } };
  rt.host = host;
  const actor = (sessionId = 'queen', cellId = 'cell') => ({ sessionId, cell: doc.cells[cellId], role: 'queen', cells: [{ cell: doc.cells[cellId], role: 'queen' }] });
  return { rt, host, live, board, actor, doc: () => doc, setLimit: (n) => { limit = n; } };
}

test('two cells competing for the last slot admit only one claim', async () => {
  const f = fixture();
  const results = await Promise.allSettled([claimBead(f.rt, f.actor(), { bead_id: 'a' }), claimBead(f.rt, f.actor('queen2', 'other'), { bead_id: 'c' })]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(Object.values(f.live).filter((b) => b.assignee).length, 1);
  assert.match(results.find((r) => r.status === 'rejected').reason.message, /limit|capacity/i);
});

test('settings change without restart, unlimited admits and repeated own claims cost no slot', async () => {
  const f = fixture();
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  assert.equal((await claimBead(f.rt, f.actor(), { bead_id: 'a' })).already_yours, true);
  await assert.rejects(claimBead(f.rt, f.actor(), { bead_id: 'b' }), /limit|capacity/i);
  f.setLimit(0);
  await claimBead(f.rt, f.actor(), { bead_id: 'b' });
  assert.equal(f.live.b.assignee, actorFor('queen'));
});

export { fixture, raw };

import * as workers from '../server/workers.js';
async function dispatchFixture(f, mode = 'ok') {
  const { createManifest } = await import('../server/manifest.js');
  const manifest = createManifest({ dir: '.' });
  let n = 0;
  f.host.sessions.spawn = async (opts) => {
    const sessionId = `worker-${++n}`;
    const ext = opts.ext.hive;
    assert.ok(opts.intent.includes(`hive_context({ scope: "bead", bead_id: "${ext.beadId}", hive_id: "${f.rt.metadata.cellForTask(opts.taskId).id}" })`));
    manifest.hooks['session.prepare']({ sessionId, taskId: opts.taskId, spawnedBy: null, host: f.host });
    await manifest.session.onBeforeDispatch({ sessionId, ext, host: f.host });
    const out = await manifest.hooks['session.launchContext']({ sid: sessionId, task: { id: opts.taskId }, reason: 'spawn', host: f.host });
    if (out?.refuse) throw new Error(out.refuse);
    if (ext.reviewId) assert.equal(f.doc().reviews[ext.reviewId].reviewerSessionId, sessionId, 'reviewer is bound before its first action');
    else if (opts.intent.includes('You are a helper on Hive cell')) assert.notEqual(f.live[ext.beadId].assignee, actorFor(sessionId), 'a helper never takes the claim');
    else assert.equal(f.live[ext.beadId].assignee, actorFor(sessionId), 'the first agent action must see its claim');
    assert(Object.values(f.doc().bindings).flat().some((b) => b.sessionId === sessionId && b.beadId === ext.beadId && b.active));
    if (mode === 'throw-after-claim') throw new Error('startup failed after claim');
    await f.beforeListed?.(sessionId);
    f.board.set(sessionId, { sessionId, taskId: opts.taskId, status: 'working' });
    return { sessionId };
  };
}

test('worker launch claims and binds before the first agent action', async () => {
  const f = fixture();
  await dispatchFixture(f);
  const out = await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build it' });
  assert.equal(out.session_id, 'worker-1');
  assert.equal(f.live.a.assignee, 'aw:worker-1');
});

test('recovery keeps launch and review bindings while core does not list the session yet', async () => {
  const { reconcileInactiveBindings, LAUNCH_GRACE_MS } = await import('../server/tracking.js');
  const { hideTool } = await import('../server/manifest.js');
  const f = holderFixture('claude');
  await launchRecording(f);
  const seen = [];
  f.beforeListed = (sid) => {
    assert.equal(f.host.sessions.get(sid), undefined);
    reconcileInactiveBindings(f.rt, f.host);
    seen.push(sid);
    assert(f.doc().bindings.cell.some((b) => b.sessionId === sid && b.active), 'binding survives startup recovery');
    for (const tool of ['hive_context', 'hive_request_input']) assert.equal(hideTool({ host: f.host, caller: sid, tool }), false, `${tool} stays visible at startup`);
    assert.equal(hideTool({ host: f.host, caller: sid, tool: 'request_human_input' }), true);
  };
  f.live.a.assignee = null; f.live.a.status = 'open';
  f.rt.snapshots.graph = buildGraph(Object.values(f.live));
  const worker = await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build it' });
  const review = await reviews.requestReview(f.rt, f.host, f.worker(worker.session_id), { bead_id: 'a', intent: 'review' });
  const helper = await workers.spawnWorker(f.rt, f.host, f.worker(worker.session_id), { bead_id: 'a', intent: 'check' }, { role: 'investigator' });
  assert.deepEqual(seen, [worker.session_id, review.session_id, helper.session_id]);

  f.board.delete(helper.session_id);
  f.rt.metadata.mutate((d) => { d.workerLaunches[helper.launch_id].state = 'refused'; });
  reconcileInactiveBindings(f.rt, f.host);
  assert.equal(f.doc().bindings.cell.find((b) => b.sessionId === helper.session_id).unboundBecause, 'Session missing');
  assert.equal(hideTool({ host: f.host, caller: helper.session_id, tool: 'hive_context' }), true);
  assert.equal(f.doc().reviews[review.review_id].reviewerSessionId, review.session_id);

  f.board.delete(review.session_id);
  reconcileInactiveBindings(f.rt, f.host);
  assert(f.doc().bindings.cell.some((b) => b.sessionId === review.session_id && b.active));
  reconcileInactiveBindings(f.rt, f.host, Date.now() + LAUNCH_GRACE_MS);
  const dropped = f.doc().bindings.cell.find((b) => b.sessionId === review.session_id);
  assert.equal(dropped.active, false);
  assert.equal(dropped.unboundBecause, 'Session missing');

  f.board.get(worker.session_id).archived = true;
  reconcileInactiveBindings(f.rt, f.host);
  const archived = f.doc().bindings.cell.find((b) => b.sessionId === worker.session_id);
  assert.equal(archived.active, false);
  assert.equal(archived.unboundBecause, 'Session archived');
});

test('a validated Hive launch grants pending membership before its task lands, without spawnedBy', async () => {
  const { createManifest } = await import('../server/manifest.js');
  const { participation } = await import('../server/access.js');
  const manifest = createManifest({ dir: '.' });
  const f = fixture();
  const cells = (sid) => participation(f.rt, f.host, sid).map((p) => `${p.cell.id}:${p.role}`);
  f.rt.metadata.mutate((d) => { d.workerLaunches.wl = { id: 'wl', cellId: 'cell', taskId: 'task', beadId: 'a', role: 'worker', sessionId: null, state: 'reserved', createdAt: Date.now() }; });
  manifest.hooks['session.prepare']({ sessionId: 'fresh', taskId: 'task', spawnedBy: null, host: f.host });
  assert.deepEqual(cells('fresh'), []);
  manifest.session.onBeforeDispatch({ sessionId: 'fresh', ext: { workerLaunchId: 'wl', beadId: 'a' }, host: f.host });
  assert.deepEqual(cells('fresh'), ['cell:worker']);
  manifest.session.onBeforeDispatch({ sessionId: 'forged', ext: { workerLaunchId: 'wl', beadId: 'a' }, host: f.host });
  manifest.session.onBeforeDispatch({ sessionId: 'unknown', ext: { workerLaunchId: 'nope', beadId: 'a' }, host: f.host });
  assert.deepEqual(cells('forged'), []);
  assert.deepEqual(cells('unknown'), []);
  f.board.set('fresh', { sessionId: 'fresh', taskId: 'other-task', status: 'working' });
  assert.deepEqual(cells('fresh'), ['other:worker']);
  f.board.delete('fresh');
  assert.deepEqual(cells('fresh'), ['cell:worker']);
  f.rt.metadata.mutate((d) => { d.workerLaunches.wl.state = 'abandoned'; });
  assert.deepEqual(cells('fresh'), []);
});

test('reservations fence duplicate launches and cross-cell claims before dispatch', async () => {
  const f = fixture();
  let release;
  const pending = new Promise((r) => { release = r; });
  f.host.sessions.spawn = () => pending;
  const job = workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build it' });
  while (!Object.values(f.doc().workerLaunches).length) await new Promise((r) => setImmediate(r));
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'duplicate' }), /reserved/);
  await assert.rejects(claimBead(f.rt, f.actor('queen2', 'other'), { bead_id: 'c' }), /limit|capacity/i);
  release({ sessionId: 'unexpected' });
  await assert.rejects(job, /unconfirmed|confirm|uncertain/i);
});

test('a failed launch after claiming retains ownership and capacity for reconciliation', async () => {
  const f = fixture();
  await dispatchFixture(f, 'throw-after-claim');
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build it' }), /uncertain/i);
  assert.equal(f.live.a.assignee, 'aw:worker-1');
  assert.equal(Object.values(f.doc().workerLaunches)[0].state, 'uncertain');
  await assert.rejects(claimBead(f.rt, f.actor(), { bead_id: 'b' }), /limit|capacity/i);
});

test('launch gate refuses a stale session identity and never transfers a claim', async () => {
  const f = fixture();
  await dispatchFixture(f);
  const out = await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build it' });
  const r = await workers.workerLaunchContext({ sid: 'imposter', task: { id: 'task' }, reason: 'spawn', ext: { workerLaunchId: out.launch_id, beadId: 'a' }, host: f.host });
  assert.match(r.refuse, /session|launch/i);
  assert.equal(f.live.a.assignee, 'aw:worker-1');
});

function reviewFixture(f) {
  f.rt.beads.update = async (id, patch, who, check) => {
    check?.({ issues: Object.values(f.live), errors: [] });
    if (patch.nextAction !== undefined) f.live[id].metadata.hive_next_action = patch.nextAction;
    if (patch.evidence) f.live[id].metadata.hive_evidence = patch.evidence;
  };
  f.host.deliver = async () => ({ mode: 'live' });
}
import * as reviews from '../server/reviews.js';



import * as tracking from '../server/tracking.js';
test('drift flags unowned or archived work but preserves idle and dormant owners and real waits', async () => {
  const f = fixture(8);
  f.live.a.status = 'in_progress';
  await f.rt.snapshots.refresh();
  assert.equal(tracking.isUntracked(f.host, f.rt.snapshots.graph, f.rt.snapshots.graph.beads.a), true);
  f.live.a.assignee = 'aw:idle';
  f.board.set('idle', { sessionId: 'idle', status: 'idle', dormant: true });
  await f.rt.snapshots.refresh();
  assert.equal(tracking.isUntracked(f.host, f.rt.snapshots.graph, f.rt.snapshots.graph.beads.a), false);
  f.board.get('idle').archived = true;
  assert.equal(tracking.isUntracked(f.host, f.rt.snapshots.graph, f.rt.snapshots.graph.beads.a), true);
  f.live.a.dependencies.push({ issue_id: 'a', depends_on_id: 'b', type: 'blocks' });
  await f.rt.snapshots.refresh();
  assert.equal(tracking.isUntracked(f.host, f.rt.snapshots.graph, f.rt.snapshots.graph.beads.a), false);
  f.live.b.status = 'closed';
  await f.rt.snapshots.refresh();
  assert.equal(tracking.isUntracked(f.host, f.rt.snapshots.graph, f.rt.snapshots.graph.beads.a), true);
});

test('untracked work has a distinct map mark even when an unclaimed bound agent is busy', async () => {
  const { primaryKind, markWords } = await import('../public/cell-view.js');
  const kind = primaryKind({ status: 'in_progress', untracked: true }, [], ['working']);
  assert.equal(kind, 'untracked');
  assert.match(markWords(kind, {}), /No active owner/);
});

test('default eight counts work across cells, excludes headings, and explicit zero is unlimited', async () => {
  const f = fixture(undefined);
  f.setLimit(undefined);
  for (let i = 0; i < 9; i++) f.live[`job-${i}`] = raw(`job-${i}`, i % 2 ? 'root' : 'other-root');
  f.live.heading = raw('heading', 'root', { status: 'in_progress', assignee: 'aw:queen', metadata: { hive_kind: 'workstream' } });
  await f.rt.snapshots.refresh();
  for (let i = 0; i < 8; i++) await claimBead(f.rt, f.actor(i % 2 ? 'queen' : 'queen2', i % 2 ? 'cell' : 'other'), { bead_id: `job-${i}` });
  await assert.rejects(claimBead(f.rt, f.actor('queen2', 'other'), { bead_id: 'job-8' }), /limit.*8/);
  f.setLimit(0);
  await claimBead(f.rt, f.actor('queen2', 'other'), { bead_id: 'job-8' });
});

test('a claimed blocked item cannot bypass the limit by updating its status', async () => {
  const f = fixture(1);
  f.live.b.assignee = 'aw:queen';
  f.live.b.status = 'deferred';
  f.rt.beads.update = async (id, patch, who, check) => { check?.({ issues: Object.values(f.live), errors: [] }); Object.assign(f.live[id], patch); };
  await f.rt.snapshots.refresh();
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'b', status: 'in_progress' }), /limit|capacity/i);
  assert.equal(f.live.b.status, 'deferred');
});

test('a swallowed binding save failure refuses startup through its in-memory dispatch identity', async () => {
  const f = fixture();
  const { createManifest } = await import('../server/manifest.js');
  const manifest = createManifest({ dir: '.' });
  f.host.sessions.spawn = async (opts) => {
    const mutate = f.rt.metadata.mutate;
    f.rt.metadata.mutate = () => { throw new Error('disk unavailable'); };
    try { manifest.session.onBeforeDispatch({ sessionId: 'worker-broken', ext: opts.ext.hive, host: f.host }); } catch {}
    const out = await manifest.hooks['session.launchContext']({ sid: 'worker-broken', task: { id: 'task' }, reason: 'spawn', host: f.host });
    f.rt.metadata.mutate = mutate;
    assert.match(out.refuse, /disk unavailable/);
    throw new Error(out.refuse);
  };
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' }), /uncertain/);
  assert.equal(f.live.a.assignee, null);
});

test('abandon fences a late dispatch and releases only the reservation, never a surviving claim', async () => {
  const f = fixture();
  f.host.sessions.spawn = async () => { throw new Error('no result'); };
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' }), /uncertain/);
  const l = Object.values(f.doc().workerLaunches)[0];
  await workers.reconcileWorkerLaunch(f.rt, f.host, f.actor(), { launch_id: l.id, abandon: true, reason: 'confirmed no process' });
  workers.workerBeforeDispatch({ sessionId: 'late', ext: { workerLaunchId: l.id }, host: f.host });
  const r = await workers.workerLaunchContext({ sid: 'late', task: { id: 'task' }, reason: 'spawn', host: f.host });
  assert.match(r.refuse, /stale|session|launch/);
  await claimBead(f.rt, f.actor(), { bead_id: 'b' });
});




test('context exposes global capacity, drift and ordinary untracked sessions from current state', async t => {
  const { buildContext } = await import('./helpers/tools.mjs');
  const f = withAttachmentStorage(t, fixture(2));
  f.live.a.assignee = 'aw:queen'; f.live.a.status = 'in_progress';
  f.live.c.assignee = 'aw:queen2'; f.live.c.status = 'in_progress';
  f.live.b.status = 'in_progress';
  f.board.set('plain', { sessionId: 'plain', taskId: 'task', status: 'working' });
  const actor = { ...f.actor('plain'), role: 'worker' };
  const out = await buildContext(f.rt, f.host, actor);
  assert.deepEqual(out.capacity, { limit: 2, unlimited: false, claimed: 2, reserved: 0, used: 2, available: 0 });
  assert.deepEqual(out.attention.untracked_beads.map((b) => b.bead_id), ['b']);
  assert(out.attention.untracked_sessions.some((s) => s.session_id === 'plain'));
  assert.equal(out.beads.find((b) => b.bead_id === 'b').untracked, true);
});

test('context lists dormant claim holders even when more than 60 sessions are bound', async t => {
  const { buildContext } = await import('./helpers/tools.mjs');
  const f = withAttachmentStorage(t, fixture(2));
  f.live.a.assignee = 'aw:holder'; f.live.a.status = 'in_progress';
  f.board.set('holder', { sessionId: 'holder', taskId: 'task', status: 'idle', dormant: true });
  f.doc().bindings.cell = Array.from({ length: 70 }, (_, i) => ({ id: `bind-${i}`, sessionId: `extra-${i}`, beadId: 'b', role: 'worker', active: true }));
  const out = await buildContext(f.rt, f.host, { ...f.actor('holder'), role: 'worker' });
  assert.deepEqual(out.attention.claims_held_by_inactive_sessions.map((s) => [s.session_id, s.status]), [['holder', 'dormant']]);
});

test('the launch gate rechecks coordinator authority before claiming', async () => {
  const f = fixture();
  f.host.sessions.spawn = async (opts) => {
    workers.workerBeforeDispatch({ sessionId: 'worker-late', ext: opts.ext.hive, host: f.host });
    f.doc().cells.cell.queenSessionId = 'replacement';
    const out = await workers.workerLaunchContext({ sid: 'worker-late', task: { id: 'task' }, reason: 'spawn', host: f.host });
    assert.match(out.refuse, /queen|coordinator/);
    throw new Error(out.refuse);
  };
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' }), /uncertain/);
  assert.equal(f.live.a.assignee, null);
});

test('an incomplete export cannot admit an explicit claim even with unlimited capacity', async () => {
  const f = fixture(0);
  f.rt.beads.claim = async (id, who, check) => { check({ issues: Object.values(f.live), errors: ['truncated line'] }); throw new Error('must refuse before write'); };
  await assert.rejects(claimBead(f.rt, f.actor(), { bead_id: 'a' }), /incomplete/);
  assert.equal(f.live.a.assignee, null);
});

test('reconciliation cannot abandon a surviving worker claim and confirms the existing session instead of respawning', async () => {
  const f = fixture(2);
  await dispatchFixture(f, 'throw-after-claim');
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' }), /uncertain/);
  const l = Object.values(f.doc().workerLaunches)[0];
  await assert.rejects(workers.reconcileWorkerLaunch(f.rt, f.host, f.actor(), { launch_id: l.id, abandon: true, reason: 'checked' }), /surviving/);
  f.board.set('worker-1', { sessionId: 'worker-1', taskId: 'task', status: 'idle', dormant: true });
  const out = await workers.reconcileWorkerLaunch(f.rt, f.host, f.actor(), { launch_id: l.id });
  assert.equal(out.state, 'launched');
  assert.equal(out.session_id, 'worker-1');
});

import * as archival from '../server/archived-claims.js';
function archiveFixture(f) {
  f.board.set('builder', { sessionId: 'builder', taskId: 'task', status: 'idle', archived: true });
  f.rt.beads.release = async (id, who, { holder, priorStatus, status, check, onStep }) => {
    check?.(f.live[id]);
    assert.equal(f.live[id].assignee, holder);
    assert.equal(f.live[id].status, priorStatus);
    onStep?.({ step: 'unclaim', state: 'started' });
    f.live[id].assignee = null;
    f.live[id].status = status;
    onStep?.({ step: 'unclaim', state: 'done' });
  };
}

test('archiving releases unfinished claims across hives and keeps each work status', async () => {
  const f = fixture(8);
  archiveFixture(f);
  for (const [id, status] of [['a', 'in_progress'], ['b', 'deferred'], ['c', 'deferred']]) { f.live[id].assignee = 'aw:builder'; f.live[id].status = status; }
  await archival.releaseArchivedClaims(f.rt, f.host, 'builder');
  for (const [id, status] of [['a', 'in_progress'], ['b', 'deferred'], ['c', 'deferred']]) { assert.equal(f.live[id].assignee, null); assert.equal(f.live[id].status, status); }
  assert.equal(Object.values(f.doc().operations).filter((op) => op.kind === 'release').length, 3);
  await archival.releaseArchivedClaims(f.rt, f.host, 'builder');
  assert.equal(Object.values(f.doc().operations).filter((op) => op.kind === 'release').length, 3);
});

test('archive cleanup does not release a replacement claimant discovered after its scan', async () => {
  const f = fixture(8);
  archiveFixture(f);
  f.live.a.assignee = 'aw:builder'; f.live.a.status = 'in_progress';
  const show = f.rt.beads.show;
  f.rt.beads.show = async (id) => { if (id === 'a') f.live.a.assignee = 'aw:replacement'; return show(id); };
  await archival.releaseArchivedClaims(f.rt, f.host, 'builder');
  assert.equal(f.live.a.assignee, 'aw:replacement');
  assert.equal(Object.keys(f.doc().operations).length, 0);
});

test('the native release fence rechecks archive state after waiting in the adapter queue', async () => {
  const f = fixture(8);
  archiveFixture(f);
  f.live.a.assignee = 'aw:builder'; f.live.a.status = 'deferred';
  const release = f.rt.beads.release;
  f.rt.beads.release = async (...args) => { f.board.get('builder').archived = false; return release(...args); };
  await archival.releaseArchivedClaims(f.rt, f.host, 'builder');
  assert.equal(f.live.a.assignee, 'aw:builder');
  assert.equal(f.live.a.status, 'deferred');
});

test('an uncertain archive release is never repeated by subsequent cleanup', async () => {
  const f = fixture(8);
  archiveFixture(f);
  f.live.a.assignee = 'aw:builder'; f.live.a.status = 'in_progress';
  let writes = 0;
  f.rt.beads.release = async () => { writes++; throw Object.assign(new Error('native timeout'), { code: 'uncertain' }); };
  await archival.releaseArchivedClaims(f.rt, f.host, 'builder');
  await archival.releaseArchivedClaims(f.rt, f.host, 'builder');
  assert.equal(writes, 1);
  assert.equal(Object.values(f.doc().operations)[0].state, 'uncertain');
});

test('archiving before spawn returns retires its reservation without resurrecting it as uncertain', async () => {
  const f = fixture(1);
  await dispatchFixture(f);
  archiveFixture(f);
  const spawn = f.host.sessions.spawn;
  f.host.sessions.spawn = async (opts) => {
    const result = await spawn(opts);
    f.board.get(result.sessionId).archived = true;
    await archival.onArchive({ sessionId: result.sessionId, host: f.host });
    return result;
  };
  const out = await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' });
  assert.equal(out.state, 'archived');
  assert.equal(f.doc().workerLaunches[out.launch_id].state, 'archived');
  assert.equal(f.live.a.assignee, null);
  assert.equal(f.live.a.status, 'in_progress');
  await claimBead(f.rt, f.actor(), { bead_id: 'b' });
});


for (const reason of ['resume', 'message', 'snooze-wake', 'headless']) {
  test(`tracked ${reason} reacquires its released claim through admission or refuses at the cap`, async () => {
    const f = fixture(1);
    await dispatchFixture(f); archiveFixture(f);
    await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' });
    f.board.get('worker-1').archived = true;
    await archival.releaseArchivedClaims(f.rt, f.host, 'worker-1');
    f.board.get('worker-1').archived = false;
    await claimBead(f.rt, f.actor(), { bead_id: 'b' });
    const payload = { sid: 'worker-1', task: { id: 'task' }, reason, host: f.host };
    const denied = await workers.workerLaunchContext(payload);
    assert.match(denied?.refuse || '', /limit|capacity/i);
    assert.equal(f.live.a.assignee, null);
    f.live.b.assignee = null;
    const allowed = await workers.workerLaunchContext(payload);
    assert.equal(allowed?.refuse, undefined);
    assert.equal(f.live.a.assignee, 'aw:worker-1');
    assert.equal(Object.values(f.doc().workerLaunches)[0].state, 'launched');
  });
}

test('relaunch identity survives restart and refuses missing, abandoned or misdirected tracking', async () => {
  const f = fixture(1); await dispatchFixture(f);
  const out = await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' });
  const payload = { sid: 'worker-1', task: { id: 'task' }, reason: 'resume', host: f.host };
  f.rt.workerDispatches.clear();
  const l = f.doc().workerLaunches[out.launch_id];
  l.state = 'abandoned';
  assert.match((await workers.workerLaunchContext(payload))?.refuse || '', /abandon|stale/i);
  l.state = 'launched';
  assert.match((await workers.workerLaunchContext({ ...payload, task: { id: 'other-task' } }))?.refuse || '', /task/i);
  delete f.doc().workerLaunches[out.launch_id];
  assert.match((await workers.workerLaunchContext(payload))?.refuse || '', /missing|stale|launch/i);
});

test('update cannot start unclaimed work and creation cannot start unclaimed work at a full cap', async () => {
  const { createBeads } = await import('../server/ops.js');
  const f = fixture(1); reviewFixture(f);
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  f.rt.beads.update = async (id, patch, who, check) => { check?.({ issues: Object.values(f.live), errors: [] }); Object.assign(f.live[id], patch); };
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'b', status: 'in_progress' }), /claim/i);
  assert.equal(f.live.b.status, 'open');
  await assert.rejects(createBeads(f.rt, f.actor(), { beads: [{ title: 'Work', status: 'in_progress' }] }), /claim/i);
  assert.equal(Object.values(f.live).some((b) => b.id.startsWith('review-')), false);
  f.live.b.status = 'in_progress';
  await f.rt.snapshots.refresh();
  await updateBead(f.rt, f.actor(), { bead_id: 'b', status: 'in_progress' });
  assert.equal(f.live.b.assignee, null, 'status-preserving released work remains released');
});

import { capacity } from '../server/admission.js';










test('an early relaunch while the spawn result is pending keeps the confirmed launch', async () => {
  const f = fixture(); await dispatchFixture(f);
  const spawn = f.host.sessions.spawn;
  f.host.sessions.spawn = async (opts) => {
    const result = await spawn(opts);
    const resumed = await workers.workerLaunchContext({ sid: result.sessionId, task: { id: 'task' }, reason: 'resume', host: f.host });
    assert.equal(resumed?.refuse, undefined);
    return result;
  };
  const out = await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' });
  assert.equal(f.doc().workerLaunches[out.launch_id].state, 'launched');
});

test('concurrent relaunches preserve a valid existing claim after queen replacement and lowering the limit', async () => {
  const f = fixture(2); await dispatchFixture(f);
  await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' });
  await claimBead(f.rt, f.actor('queen2', 'other'), { bead_id: 'c' });
  f.setLimit(1);
  f.doc().cells.cell.queenSessionId = 'replacement';
  f.board.set('replacement', { sessionId: 'replacement', taskId: 'task', status: 'working' });
  const results = await Promise.all(['resume', 'message'].map((reason) => workers.workerLaunchContext({ sid: 'worker-1', task: { id: 'task' }, reason, host: f.host })));
  assert(results.every((r) => !r?.refuse));
  assert.equal(f.live.a.assignee, 'aw:worker-1');
  await f.rt.snapshots.refresh();
  assert.equal(capacity(f.rt).used, 2);
});


test('review starts on the existing bead at full capacity, without a bead or link and without taking its builder claim', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  assert.equal(out.bead_id, 'a');
  assert.equal(f.live.a.assignee, 'aw:queen');
  assert.equal(Object.keys(f.live).length, 7);
  assert.equal(f.live.a.dependencies.length, 1);
  const review = f.doc().reviews[out.review_id];
  assert.equal(review.state, 'in_review');
  assert.equal(review.reviewerSessionId, 'worker-1');
  assert(f.doc().bindings.cell.some((b) => b.sessionId === 'worker-1' && b.beadId === 'a' && b.role === 'reviewer' && b.active));
  assert.equal(capacity(f.rt).used, 1);
});

test('only the bound reviewer can give a verdict on work; generic finish cannot bypass the review', async () => {
  const { finishBead } = await import('../server/ops.js');
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  const args = { bead_id: 'a', verdict: 'changes_requested', summary: 'Fix the race' };
  await assert.rejects(reviews.reviewVerdict(f.rt, f.host, f.actor(), args), /reviewer/);
  await assert.rejects(finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'skip review' }), /review/);
  await reviews.reviewVerdict(f.rt, f.host, f.actor('worker-1'), args);
  await reviews.reviewVerdict(f.rt, f.host, f.actor('worker-1'), args);
  assert.equal(f.live.a.status, 'in_progress');
  assert.equal(f.live.a.assignee, 'aw:queen');
  assert.equal(Object.values(f.doc().reviews)[0].state, 'changes_requested');
  assert.match(f.live.a.metadata.hive_next_action, /Fix the race/);
  assert.equal(f.live.a.metadata.hive_evidence.length, 1);
});

async function reviewRounds(f) {
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  const reviewer = f.actor(out.session_id);
  const give = (verdict, commit, summary = `${verdict} ${commit}`, who = reviewer) => reviews.reviewVerdict(f.rt, f.host, who, { bead_id: 'a', verdict, summary, ...(commit ? { commit } : {}) });
  return { out, reviewer, give, record: () => f.doc().reviews[out.review_id] };
}

test('a retained reviewer records a new round on a later commit after changes requested, keeping earlier rounds', async () => {
  const { reviewFields } = await import('../server/review-state.js');
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const { give, record, out } = await reviewRounds(f);
  await give('changes_requested', '128e9c8');
  assert.equal(record().state, 'changes_requested');
  const result = await give('approved', '9f54fb4');
  assert.equal(result.verdict, 'approved');
  assert.equal(result.review_id, out.review_id);
  assert.equal(Object.keys(f.doc().reviews).length, 1);
  assert.equal(record().state, 'approved');
  assert.equal(record().round, 2);
  assert.equal(record().commit, '9f54fb4');
  assert.equal(record().reviewerSessionId, out.session_id);
  assert.equal(record().history.length, 1);
  assert.deepEqual({ round: record().history[0].round, commit: record().history[0].commit, value: record().history[0].verdict.value }, { round: 1, commit: '128e9c8', value: 'changes_requested' });
  assert.equal(reviewFields(f.rt, 'a').reviewState, 'approved');
  assert.equal(reviewFields(f.rt, 'a').review.summary, 'approved 9f54fb4');
  const labels = f.live.a.metadata.hive_evidence.map((e) => e.label);
  assert.equal(labels.length, 2);
  assert.equal(new Set(labels).size, 2);
  assert.match(f.live.a.metadata.hive_next_action, /approved/i);
  assert.equal(Object.values(f.doc().operations).filter((op) => op.kind === 'review-verdict' && op.state === 'applied').length, 2);
});

test('repeated rounds of changes requested notify the builder each time and keep every earlier verdict', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const sent = []; f.host.deliver = async (sid, text) => { sent.push(text); return { mode: 'live' }; };
  const { give, record } = await reviewRounds(f);
  await give('changes_requested', 'c1'); await give('changes_requested', 'c2'); await give('approved', 'c3');
  assert.equal(record().round, 3);
  assert.deepEqual(record().history.map((h) => [h.round, h.commit, h.verdict.value]), [[1, 'c1', 'changes_requested'], [2, 'c2', 'changes_requested']]);
  assert.equal(sent.filter((t) => /requested changes/.test(t)).length, 2);
  assert.equal(f.live.a.metadata.hive_evidence.length, 3);
});

test('an approved verdict is delivered to the builder once, through host.deliver so a dormant builder wakes', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const sent = []; f.host.deliver = async (sid, text) => { sent.push({ sid, text }); return { mode: 'dormant' }; };
  const { give, record } = await reviewRounds(f);
  await give('approved', 'c1', 'Looks right');
  await give('approved', 'c1', 'Looks right');
  const builder = f.actor().sessionId;
  const approvals = sent.filter((m) => /Review of a approved at commit c1/.test(m.text));
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].sid, builder);
  assert.match(approvals[0].text, /Looks right/);
  assert.equal(record().delivery.state, 'delivered');
});

test('recovery never sends legacy, carried or superseded approvals to the builder', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const sent = []; f.host.deliver = async (sid, text) => { sent.push({ sid, text }); return { mode: 'live' }; };
  const { give, out } = await reviewRounds(f);
  await give('approved', 'c1', 'Looks right');
  const approvals = () => sent.filter((m) => /Review of a approved/.test(m.text)).length;
  assert.equal(approvals(), 1);
  const resend = async (edit) => {
    f.rt.metadata.mutate((d) => { const r = d.reviews[out.review_id]; delete r.delivery; edit(r, d); });
    await reviews.recoverReviews(f.rt, f.host);
  };
  // An approval recorded before builders were told (no notifyBuilder marker).
  await resend((r) => { delete r.verdict.notifyBuilder; });
  assert.equal(approvals(), 1);
  // A pure-rebase carry: approval-follow owns that notice.
  await resend((r) => { r.verdict = { ...r.verdict, notifyBuilder: true, carriedFrom: { round: 1, commit: 'c1' } }; });
  assert.equal(approvals(), 1);
  // An approval superseded by a newer review of the same work.
  await resend((r, d) => {
    delete r.verdict.carriedFrom;
    d.reviews.newer = { id: 'newer', cellId: r.cellId, workBeadId: r.workBeadId, state: 'changes_requested', createdAt: (r.createdAt || 0) + 1 };
  });
  assert.equal(approvals(), 1);
  // The current, reviewer-given approval is still sent once on recovery.
  await resend((r, d) => { delete d.reviews.newer; });
  assert.equal(approvals(), 2);
});

test('an identical repeat of the latest round stays idempotent and a conflicting verdict for the same commit is refused', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const { give, record } = await reviewRounds(f);
  await give('changes_requested', 'c1', 'Fix it');
  await give('changes_requested', 'c1', 'Fix it');
  assert.equal(record().round, 1);
  assert.equal(f.live.a.metadata.hive_evidence.length, 1);
  await assert.rejects(give('approved', 'c1', 'Fix it'), /different verdict/);
  await assert.rejects(give('changes_requested', 'c1', 'Other findings'), /different verdict/);
  await give('approved', 'c2', 'Clean');
  await give('approved', 'c2', 'Clean');
  assert.equal(record().round, 2);
  assert.equal(f.live.a.metadata.hive_evidence.length, 2);
  await assert.rejects(give('changes_requested', 'c2', 'Clean'), /different verdict/);
  await assert.rejects(give('changes_requested', 'c1', 'Fix it'), /different verdict|earlier round/);
  assert.equal(record().state, 'approved');
  assert.equal(f.live.a.metadata.hive_evidence.length, 2);
});

test('an approved review cannot be reopened, and a new round needs a different commit and the bound reviewer', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const { give, record, out } = await reviewRounds(f);
  await give('approved', 'c1');
  await assert.rejects(give('changes_requested', 'c2'), /different verdict/);
  assert.equal(record().round || 1, 1);
  const g = fixture(1); reviewFixture(g); await dispatchFixture(g);
  const second = await reviewRounds(g);
  await second.give('changes_requested', 'c1');
  await assert.rejects(second.give('approved', 'c2', 'x', g.actor()), /reviewer/);
  await assert.rejects(second.give('approved', 'c2', 'x', g.actor('worker-9')), /reviewer|access|session/i);
  assert.equal(second.record().state, 'changes_requested');
  assert.equal(second.record().round || 1, 1);
});

test('a verdict without a commit keeps the earlier single-verdict behaviour', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const { give, record } = await reviewRounds(f);
  await give('changes_requested');
  await assert.rejects(give('approved'), /different verdict/);
  await give('changes_requested');
  assert.equal(record().state, 'changes_requested');
  await give('approved', 'c2');
  assert.equal(record().round, 2);
  assert.equal(record().history[0].commit, undefined);
});

test('a new round is an open review until its verdict: finish is refused and a failed write is retried in the same round', async () => {
  const { finishBead } = await import('../server/ops.js');
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const { give, record } = await reviewRounds(f);
  await give('changes_requested', 'c1');
  const update = f.rt.beads.update; let fail = true;
  f.rt.beads.update = async (...args) => { if (fail) { fail = false; throw new Error('receipt lost'); } return update(...args); };
  await assert.rejects(give('approved', 'c2'), /receipt lost/);
  assert.equal(record().round, 2);
  assert.equal(record().history.length, 1);
  assert.notEqual(record().state, 'changes_requested');
  await assert.rejects(finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'skip' }), /review/);
  await give('approved', 'c2');
  assert.equal(record().state, 'approved');
  assert.equal(record().round, 2);
  assert.equal(record().history.length, 1);
});

test('a new round is not opened on work that closed meanwhile, and the reopen holds the bead lock', async () => {
  const { withLock } = await import('../server/ops.js');
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const { give, record } = await reviewRounds(f);
  await give('changes_requested', 'c1');
  let release; const gate = new Promise((r) => { release = r; });
  const held = withLock('bead:a', async () => { await gate; f.live.a.status = 'closed'; });
  const pending = give('approved', 'c2');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(record().state, 'changes_requested');
  assert.equal(record().round, 1);
  release(); await held;
  await assert.rejects(pending, /missing or closed/);
  assert.equal(record().state, 'changes_requested');
  assert.equal(record().round, 1);
  assert.equal(record().history, undefined);
});

test('startReviewRound only starts from a settled verdict and replaces the stale summary', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const { give, record, out } = await reviewRounds(f);
  assert.throws(() => reviews.startReviewRound(f.rt, out.review_id, { commit: 'c1' }), /settled.*verdict/);
  await give('approved', 'c1', 'Looks fine');
  reviews.startReviewRound(f.rt, out.review_id, { commit: 'c2' });
  assert.equal(record().state, 'in_review');
  assert.equal(record().history[0].verdict.value, 'approved');
  const g = fixture(1); reviewFixture(g); await dispatchFixture(g);
  const second = await reviewRounds(g);
  await second.give('changes_requested', 'c1', 'Old findings');
  reviews.startReviewRound(g.rt, second.out.review_id, { commit: 'c2' });
  assert.equal(second.record().state, 'in_review');
  assert.doesNotMatch(second.record().summary, /Old findings/);
  assert.equal(second.record().history[0].summary, 'Old findings');
  g.doc().operations[second.record().history[0].verdictOpId] && (g.doc().operations[second.record().history[0].verdictOpId].state = 'uncertain');
  await second.give('changes_requested', 'c2', 'Again');
  g.doc().operations[second.record().verdictOpId].state = 'uncertain';
  assert.throws(() => reviews.startReviewRound(g.rt, second.out.review_id, { commit: 'c3' }), /settled|unsettled/);
});

test('concurrent full-cap reviews across cells share their work slots, including after builder release/archive', async () => {
  const f = fixture(2); reviewFixture(f); await dispatchFixture(f); archiveFixture(f);
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  await claimBead(f.rt, f.actor('queen2', 'other'), { bead_id: 'c' });
  await Promise.all([reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review a' }), reviews.requestReview(f.rt, f.host, f.actor('queen2', 'other'), { bead_id: 'c', intent: 'review c' })]);
  assert.equal(capacity(f.rt).used, 2);
  f.live.a.assignee = null;
  f.board.get('queen2').archived = true;
  await archival.releaseArchivedClaims(f.rt, f.host, 'queen2');
  assert.equal(capacity(f.rt).used, 2);
  await assert.rejects(claimBead(f.rt, f.actor(), { bead_id: 'b' }), /limit/);
});

test('a review of uncounted work needs capacity and standalone review-kind work is not exempt', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'b', intent: 'review' }), /limit/);
  assert.equal(Object.keys(f.doc().reviews).length, 0);
  f.live.b.metadata.hive_kind = 'review'; await f.rt.snapshots.refresh();
  await assert.rejects(claimBead(f.rt, f.actor(), { bead_id: 'b' }), /limit/);
});

test('capacity is the union of actual work, open reviews and all reservations including missing targets', async () => {
  const f = fixture(3);
  f.live.a.assignee = 'aw:queen'; f.live.a.status = 'in_progress';
  f.doc().reviews.r = { id: 'r', workBeadId: 'a', cellId: 'cell', state: 'in_review' };
  f.doc().workerLaunches.rev = { id: 'rev', beadId: 'a', state: 'uncertain' };
  f.doc().workerLaunches.missing = { id: 'missing', beadId: 'missing', state: 'reserved' };
  f.doc().operations.claim = { id: 'claim', kind: 'claim', state: 'pending', intent: { beadId: 'missing' } };
  await f.rt.snapshots.refresh();
  assert.deepEqual(capacity(f.rt), { limit: 3, unlimited: false, claimed: 1, reserved: 1, used: 2, available: 1 });
});

test('an uncertain reviewer launch keeps its wait and reservation and only explicit reconciliation permits replacement', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const spawn = f.host.sessions.spawn;
  f.host.sessions.spawn = async () => { throw new Error('startup unavailable'); };
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' }), /remains a wait/);
  const record = Object.values(f.doc().reviews)[0];
  assert.equal(record.state, 'requested');
  assert.equal(capacity(f.rt).used, 1);
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review again' }), /unsettled/);
  await workers.reconcileWorkerLaunch(f.rt, f.host, f.actor(), { launch_id: record.launchId, abandon: true, reason: 'no process started' });
  f.host.sessions.spawn = spawn;
  const replacement = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'retry review' });
  assert.equal(replacement.review_id, record.id);
  assert.equal(Object.keys(f.doc().reviews).length, 1);
});

test('archive recovery leaves a pending wait, fences the stale reviewer and allows a deliberate replacement', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f); archiveFixture(f);
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  const first = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  assert.ok(f.doc().reviews[first.review_id].requestedAt >= f.doc().reviews[first.review_id].createdAt);
  const oldRequest = Date.now() - 4 * 60 * 60000;
  Object.assign(f.doc().reviews[first.review_id], { createdAt: oldRequest, requestedAt: oldRequest });
  f.board.get(first.session_id).archived = true;
  await archival.onArchive({ sessionId: first.session_id, host: f.host });
  assert.equal(f.doc().reviews[first.review_id].state, 'requested');
  assert.equal(f.live.a.assignee, 'aw:queen');
  assert.equal(capacity(f.rt).used, 1);
  f.board.get(first.session_id).archived = false;
  const payload = { sid: first.session_id, task: { id: 'task' }, reason: 'resume', host: f.host };
  assert.match((await workers.workerLaunchContext(payload))?.refuse || '', /archived|replaced|reviewer/);
  await assert.rejects(reviews.reviewVerdict(f.rt, f.host, f.actor(first.session_id), { bead_id: 'a', verdict: 'approved', summary: 'late' }), /reviewer/);
  const next = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'replace' });
  assert.equal(next.review_id, first.review_id);
  assert.notEqual(next.session_id, first.session_id);
  assert.equal(f.doc().reviews[first.review_id].reviewerSessionId, next.session_id);
  assert.ok(f.doc().reviews[first.review_id].requestedAt > oldRequest);
  assert.equal(f.doc().reviews[first.review_id].createdAt, oldRequest);
  assert.match((await workers.workerLaunchContext(payload))?.refuse || '', /replaced|reviewer/);
});

test('only a coordinator may cancel, cancellation is explicit and fences verdict and relaunch without changing work', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  const args = { bead_id: 'a', reason: 'Target replaced' };
  await assert.rejects(reviews.cancelReview(f.rt, f.host, f.actor(out.session_id), args), /queen|coordinator/);
  await reviews.cancelReview(f.rt, f.host, f.actor(), args);
  assert.equal(f.doc().reviews[out.review_id].state, 'cancelled');
  assert.equal(f.live.a.assignee, 'aw:queen'); assert.equal(f.live.a.status, 'in_progress');
  assert.equal(f.live.a.metadata.hive_evidence, undefined);
  await assert.rejects(reviews.reviewVerdict(f.rt, f.host, f.actor(out.session_id), { bead_id: 'a', verdict: 'approved', summary: 'late' }), /reviewer/);
  assert.match((await workers.workerLaunchContext({ sid: out.session_id, task: { id: 'task' }, reason: 'message', host: f.host }))?.refuse || '', /cancelled|stale/);
  const next = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'new review' });
  assert.notEqual(next.review_id, out.review_id);
});

test('lost verdict receipt is recovered once from evidence without another write or an invented verdict', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  const update = f.rt.beads.update; let writes = 0;
  f.rt.beads.update = async (...args) => { writes++; await update(...args); throw Object.assign(new Error('receipt lost'), { code: 'uncertain' }); };
  const args = { bead_id: 'a', verdict: 'approved', summary: 'Checks pass' };
  await assert.rejects(reviews.reviewVerdict(f.rt, f.host, f.actor(out.session_id), args), /receipt lost/);
  await reviews.recoverReviews(f.rt, f.host);
  await reviews.reviewVerdict(f.rt, f.host, f.actor(out.session_id), args);
  assert.equal(writes, 1); assert.equal(f.live.a.metadata.hive_evidence.length, 1);
  assert.equal(f.doc().reviews[out.review_id].state, 'approved');
  assert.equal(Object.values(f.doc().operations).find((op) => op.kind === 'review-verdict').state, 'applied');
});

test('an unconfirmed verdict is never replayed and cannot be silently cancelled', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  let writes = 0; f.rt.beads.update = async () => { writes++; throw Object.assign(new Error('timeout'), { code: 'uncertain' }); };
  const args = { bead_id: 'a', verdict: 'approved', summary: 'Checks pass' };
  await assert.rejects(reviews.reviewVerdict(f.rt, f.host, f.actor(out.session_id), args), /timeout/);
  await assert.rejects(reviews.reviewVerdict(f.rt, f.host, f.actor(out.session_id), args), /unsettled/);
  await assert.rejects(reviews.cancelReview(f.rt, f.host, f.actor(), { bead_id: 'a', reason: 'skip' }), /pending verdict/);
  assert.equal(writes, 1); assert.equal(f.doc().reviews[out.review_id].state, 'in_review');
});

test('a reviewer unbound at the final export cannot record a verdict', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  const update = f.rt.beads.update;
  f.rt.beads.update = async (...args) => { f.doc().bindings.cell.find((b) => b.reviewId === out.review_id).active = false; return update(...args); };
  await assert.rejects(reviews.reviewVerdict(f.rt, f.host, f.actor(out.session_id), { bead_id: 'a', verdict: 'approved', summary: 'pass' }), /changed/);
  assert.equal(f.live.a.metadata.hive_evidence, undefined);
  await reviews.cancelReview(f.rt, f.host, f.actor(), { bead_id: 'a', reason: 'Reviewer removed' });
  assert.equal(f.doc().reviews[out.review_id].state, 'cancelled');
});

test('context and map project the review wait on the work bead and track reviewer activity without owner drift', async t => {
  const { buildContext } = await import('./helpers/tools.mjs');
  const { projectForGraph } = await import('../server/projection.js');
  const { primaryKind, beadTile } = await import('../public/cell-view.js');
  const f = withAttachmentStorage(t, fixture(1)); reviewFixture(f); await dispatchFixture(f);
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'Review races' });
  f.live.a.status = 'in_progress'; await f.rt.snapshots.refresh();
  const projected = () => projectForGraph({ runtime: f.rt, snapshot: { graph: f.rt.snapshots.graph, revision: 1 } });
  const context = await buildContext(f.rt, f.host, { ...f.actor(out.session_id), role: 'worker' }, { bead_id: 'a' });
  f.rt.paths = { beadsWorkspace: '/temporary-test-store' };
  assert.equal(context.focus.reviewState, 'in_review');
  assert.equal(context.focus.waiting_for_review, true);
  assert.equal(context.attention.reviews_awaiting_verdict.length, 1);
  assert(!context.attention.untracked_beads.some((b) => b.bead_id === 'a'));
  assert(!context.attention.untracked_sessions.some((s) => s.session_id === out.session_id));
  let hive = projected();
  assert.equal(Object.keys(hive.beads).length, 7);
  assert.equal(primaryKind(hive.beads.a, [], []), 'review-working');
  const workingTile = beadTile({ hive, graph: { sessions: [...f.board.values()] } }, hive.beads.a, { cellId: 'cell', x: 0, y: 0, layout: { groupHeads: [], parentHead: {}, halo: {}, rootId: 'root' } }, new Map());
  for (const text of [workingTile.title, workingTile.mark.title, workingTile.ariaLabel]) assert.match(text, /Review races/);
  f.board.get(out.session_id).status = 'idle';
  hive = projected();
  assert.equal(primaryKind(hive.beads.a, [], []), 'review-pending');
  assert.equal(primaryKind(hive.beads.a, [], ['needs']), 'person');
  const tile = beadTile({ hive, graph: { sessions: [...f.board.values()] } }, hive.beads.a, { cellId: 'cell', x: 0, y: 0, layout: { groupHeads: [], parentHead: {}, halo: {}, rootId: 'root' } }, new Map());
  assert.match(tile.ariaLabel, /review pending/i);
  assert.equal(tile.mark.kind, 'review-pending');
  for (const text of [tile.title, tile.mark.title, tile.ariaLabel]) assert.match(text, /Review races/);
  f.board.get(out.session_id).archived = true;
  hive = projected();
  assert.equal(hive.beads.a.reviewState, 'requested');
  assert.equal(primaryKind(hive.beads.a, [], []), 'review-pending');
});

test('review marks have rendered glyphs and both states appear in the map Key', async (t) => {
  const { legend } = await import('../public/cell-view.js');
  const { primaryMark } = await import('../public/hex-grid.js');
  const previousDocument = globalThis.document; const previousNode = globalThis.Node;
  class Element {
    constructor(text = '') { this.text = text; this.children = []; this.attributes = {}; this.dataset = {}; this.style = {}; }
    setAttribute(k, v) { this.attributes[k] = v; }
    append(child) { this.children.push(child); }
    addEventListener() {}
  }
  globalThis.Node = Element;
  globalThis.document = { createElement: () => new Element(), createElementNS: () => new Element(), createTextNode: (text) => new Element(text) };
  t.after(() => { globalThis.document = previousDocument; globalThis.Node = previousNode; });
  const words = (node) => node.text + node.children.map(words).join(' ');
  for (const kind of ['review-working', 'review-pending']) {
    const mark = primaryMark(kind, 'Review');
    const disc = mark.children.find(n => n.attributes.class === 'hive-pm-bg');
    assert.equal(disc.attributes.r, '7.5');
    const glyph = mark.children.find(n => n.attributes.class === 'hive-pm-glyph');
    assert.equal(glyph.attributes.transform, 'scale(0.48) translate(-12 -12)');
    assert.deepEqual(glyph.children.map(n => n.attributes), [
      { cx: '11', cy: '11', r: '8' }, { d: 'm21 21-4.3-4.3' },
    ]);
    assert(!mark.children.some(n => n.attributes.class === 'hive-pm-line'));
  }
  assert.match(words(legend()), /reviewer working/);
  assert.match(words(legend()), /review pending/);
});

test('a review request respects an unsettled status-preserving release', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  f.doc().operations.release = { id: 'release', kind: 'release', cellId: 'cell', state: 'uncertain', intent: { beadId: 'a', holder: 'aw:queen', priorStatus: 'in_progress', status: 'in_progress' } };
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' }), /must be reconciled/);
  assert.equal(Object.keys(f.doc().reviews).length, 0);
});

test('a concurrent review request and generic finish cannot leave closed work with an open review', async () => {
  const { finishBead } = await import('../server/ops.js');
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  f.rt.beads.close = async (id) => { f.live[id].status = 'closed'; };
  const results = await Promise.allSettled([
    reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' }),
    finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'finished' }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert(!(f.live.a.status === 'closed' && Object.values(f.doc().reviews).some((r) => ['requested', 'in_review'].includes(r.state))));
});

test('launch reconciliation cannot reactivate a reviewer cancelled during its queued read', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  f.doc().workerLaunches[out.launch_id].state = 'uncertain';
  const show = f.rt.beads.show; let once = true;
  f.rt.beads.show = async (id) => {
    if (once) { once = false; await reviews.cancelReview(f.rt, f.host, f.actor(), { bead_id: 'a', reason: 'cancelled during reconciliation' }); }
    return show(id);
  };
  const result = await workers.reconcileWorkerLaunch(f.rt, f.host, f.actor(), { launch_id: out.launch_id });
  assert.equal(result.state, 'cancelled');
  assert.equal(f.doc().workerLaunches[out.launch_id].state, 'cancelled');
  assert(f.doc().bindings.cell.filter((b) => b.reviewId === out.review_id).every((b) => !b.active));
});

test('reviewer startup rechecks coordinator authority after a delayed snapshot read', async () => {
  const f = fixture(1); reviewFixture(f);
  f.host.sessions.spawn = async (opts) => {
    workers.workerBeforeDispatch({ sessionId: 'reviewer', ext: opts.ext.hive, host: f.host });
    const load = f.rt.beads.loadSnapshot;
    f.rt.beads.loadSnapshot = async (opts) => { const out = await load(opts); f.doc().cells.cell.queenSessionId = 'replacement'; return out; };
    const result = await workers.workerLaunchContext({ sid: 'reviewer', task: { id: 'task' }, reason: 'spawn', host: f.host });
    assert.match(result?.refuse || '', /queen|coordinator/);
    throw new Error(result.refuse);
  };
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' }), /queen|coordinator/);
  assert.equal(Object.values(f.doc().reviews)[0].reviewerSessionId, null);
});

test('a disappeared reviewer cannot give a verdict through its retained binding', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  f.board.delete(out.session_id);
  await assert.rejects(reviews.reviewVerdict(f.rt, f.host, f.actor(out.session_id), { bead_id: 'a', verdict: 'approved', summary: 'late' }), /reviewer/);
  assert.equal(f.live.a.metadata.hive_evidence, undefined);
});

test('review admission cannot deadlock a same-bead status update or later cross-cell claims', async (t) => {
  const f = fixture(8); reviewFixture(f); await dispatchFixture(f);
  const update = f.rt.beads.update;
  f.rt.beads.update = async (id, patch, ...args) => { await update(id, patch, ...args); if (patch.status) f.live[id].status = patch.status; };
  let entered; let release;
  const reachedSnapshot = new Promise((resolve) => { entered = resolve; });
  const snapshotGate = new Promise((resolve) => { release = resolve; });
  const refresh = f.rt.snapshots.refresh; let pause = true;
  f.rt.snapshots.refresh = async () => {
    if (pause) { pause = false; entered(); await snapshotGate; }
    return refresh();
  };
  const request = reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  await reachedSnapshot;
  const status = updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'deferred', resume_review_at: '2099-01-01' });
  await new Promise(setImmediate);
  const otherCell = claimBead(f.rt, f.actor('queen2', 'other'), { bead_id: 'c' });
  release();
  let timer;
  t.after(() => clearTimeout(timer));
  await Promise.race([
    Promise.all([request, status, otherCell]),
    new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('Review, status update and cross-cell admission deadlocked')), 1000); }),
  ]);
  assert.equal(f.live.a.status, 'deferred');
  assert.equal(f.live.c.assignee, 'aw:queen2');
  assert.equal(Object.values(f.doc().reviews)[0].state, 'in_review');
});

test('worker relaunch releases admission before taking the bead lock needed by a competing update', async (t) => {
  const f = fixture(8); reviewFixture(f); await dispatchFixture(f);
  await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' });
  let entered; let release;
  const reachedSnapshot = new Promise((resolve) => { entered = resolve; });
  const snapshotGate = new Promise((resolve) => { release = resolve; });
  const load = f.rt.beads.loadSnapshot; let pause = true;
  f.rt.beads.loadSnapshot = async (opts) => { if (pause) { pause = false; entered(); await snapshotGate; } return load(opts); };
  const resume = workers.workerLaunchContext({ sid: 'worker-1', task: { id: 'task' }, reason: 'resume', host: f.host });
  await reachedSnapshot;
  const status = updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'deferred', resume_review_at: '2099-01-01' });
  await new Promise(setImmediate);
  const otherCell = claimBead(f.rt, f.actor('queen2', 'other'), { bead_id: 'c' });
  release();
  let timer; t.after(() => clearTimeout(timer));
  const results = await Promise.race([
    Promise.all([resume, status, otherCell]),
    new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('Worker relaunch deadlocked admission')), 1000); }),
  ]);
  assert.equal(results[0]?.refuse, undefined);
  assert.equal(f.live.a.assignee, 'aw:worker-1');
  assert.equal(f.live.c.assignee, 'aw:queen2');
});

test('archive cleanup takes admission only after releasing the bead lock, allowing competing updates and claims', async (t) => {
  const f = fixture(8); reviewFixture(f); archiveFixture(f);
  f.live.a.assignee = 'aw:builder'; f.live.a.status = 'in_progress'; await f.rt.snapshots.refresh();
  let entered; let release;
  const reachedRelease = new Promise((resolve) => { entered = resolve; });
  const releaseGate = new Promise((resolve) => { release = resolve; });
  const nativeRelease = f.rt.beads.release;
  f.rt.beads.release = async (...args) => { entered(); await releaseGate; return nativeRelease(...args); };
  const cleanup = archival.releaseArchivedClaims(f.rt, f.host, 'builder');
  await reachedRelease;
  const status = updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'deferred', resume_review_at: '2099-01-01' });
  await new Promise(setImmediate);
  const otherCell = claimBead(f.rt, f.actor('queen2', 'other'), { bead_id: 'c' });
  release();
  let timer; t.after(() => clearTimeout(timer));
  await Promise.race([
    Promise.all([cleanup, status, otherCell]),
    new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('Archive cleanup deadlocked admission')), 1000); }),
  ]);
  assert.equal(f.live.a.assignee, null);
  assert.equal(f.live.c.assignee, 'aw:queen2');
});

function incompleteAdmissionFixture(f) {
  f.live.a.assignee = 'aw:queen'; f.live.a.status = 'in_progress';
  const partial = () => buildGraph(Object.values(f.live).filter((b) => b.id !== 'a'));
  f.rt.snapshots.refresh = async () => { f.rt.snapshots.graph = partial(); return f.rt.snapshots.current; };
  f.rt.beads.loadSnapshot = async ({ all = false } = {}) => {
    if (all) throw Object.assign(new Error('Cannot read ownership from an incomplete Beads export.'), { code: 'refused' });
    return partial();
  };
}

test('review request refuses a partial display export before recording or launching another work slot', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f); incompleteAdmissionFixture(f);
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'b', intent: 'review' }), /incomplete/);
  assert.equal(Object.keys(f.doc().reviews).length, 0);
  assert.equal(Object.keys(f.doc().workerLaunches).length, 0);
  assert.equal(f.live.a.assignee, 'aw:queen');
});

test('worker spawn preflight refuses a partial display export before reserving or dispatching', async () => {
  const f = fixture(1); await dispatchFixture(f); incompleteAdmissionFixture(f);
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'b', intent: 'build' }), /incomplete/);
  assert.equal(Object.keys(f.doc().workerLaunches).length, 0);
  assert.equal(f.live.b.assignee, null);
});

for (const role of ['worker', 'reviewer']) test(`${role} startup refuses a partial export before claim or binding`, async () => {
  const f = fixture(1); incompleteAdmissionFixture(f);
  f.doc().workerLaunches.launch = { id: 'launch', cellId: 'cell', taskId: 'task', beadId: 'b', requestedBy: 'queen', sessionId: 'new-session', state: 'binding', role, ...(role === 'reviewer' ? { reviewId: 'review' } : {}) };
  if (role === 'reviewer') f.doc().reviews.review = { id: 'review', workBeadId: 'b', cellId: 'cell', state: 'requested', launchId: 'launch', reviewerSessionId: null };
  const claim = f.rt.beads.claim; let attemptedClaim = false;
  f.rt.beads.claim = async (...args) => { attemptedClaim = true; return claim(...args); };
  const out = await workers.workerLaunchContext({ sid: 'new-session', task: { id: 'task' }, reason: 'spawn', host: f.host });
  assert.match(out?.refuse || '', /incomplete/);
  assert.equal(attemptedClaim, false);
  assert.equal((f.doc().bindings.cell || []).length, 0);
  assert.equal(f.doc().reviews.review?.reviewerSessionId || null, null);
});

test('an unbound reviewer cannot forge recovery evidence after a definitely refused verdict', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  const update = f.rt.beads.update;
  f.rt.beads.update = async (...args) => { f.doc().bindings.cell.find((b) => b.reviewId === out.review_id).active = false; return update(...args); };
  await assert.rejects(reviews.reviewVerdict(f.rt, f.host, f.actor(out.session_id), { bead_id: 'a', verdict: 'approved', summary: 'Forged approval' }), /changed/);
  f.rt.beads.update = update;
  let refused;
  try { await updateBead(f.rt, f.actor(out.session_id), { bead_id: 'a', add_evidence: [{ label: `Review ${out.review_id}: approved`, kind: 'review', detail: 'Forged approval' }] }); }
  catch (err) { refused = err; }
  await reviews.recoverReviews(f.rt, f.host);
  assert.equal(f.doc().reviews[out.review_id].state, 'in_review');
  assert.equal(f.doc().reviews[out.review_id].verdict, undefined);
  assert.match(refused?.message || '', /reserved/);
});

test('failed verdict intent is cleared before even preexisting matching evidence is considered', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  const record = f.doc().reviews[out.review_id];
  record.verdictOpId = 'failed'; record.verdict = { by: out.session_id, value: 'approved', summary: 'Forged approval', at: Date.now() };
  f.doc().operations.failed = { id: 'failed', kind: 'review-verdict', actor: actorFor(out.session_id), beadIds: ['a'], state: 'error' };
  f.live.a.metadata.hive_evidence = [{ label: `Review ${out.review_id}: approved`, by: actorFor(out.session_id), detail: 'Forged approval' }];
  await reviews.recoverReviews(f.rt, f.host);
  assert.equal(f.doc().reviews[out.review_id].state, 'in_review');
  assert.equal(f.doc().reviews[out.review_id].verdict, undefined);
});

test('recovery requires a managed verdict operation for the same work and reviewer', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  const record = f.doc().reviews[out.review_id];
  record.verdictOpId = 'unrelated'; record.verdict = { by: out.session_id, value: 'approved', summary: 'Forged approval', at: Date.now() };
  f.doc().operations.unrelated = { id: 'unrelated', kind: 'update-bead', actor: actorFor(out.session_id), beadIds: ['a'], state: 'applied' };
  f.live.a.metadata.hive_evidence = [{ label: `Review ${out.review_id}: approved`, by: actorFor(out.session_id), detail: 'Forged approval' }];
  await reviews.recoverReviews(f.rt, f.host);
  assert.equal(f.doc().reviews[out.review_id].state, 'in_review');
});

test('ordinary evidence input reserves managed review labels for verdict receipts', async () => {
  const { evidenceInput } = await import('../server/ops.js');
  assert.throws(() => evidenceInput([{ label: 'Review review_123456789abc: approved' }], 'aw:worker'), /reserved/);
  assert.equal(evidenceInput([{ label: 'PR review findings', detail: 'Useful notes' }], 'aw:worker').length, 1);
});

for (const phase of ['spawn', 'gate']) test(`review cancellation during the ${phase} strict read cannot resurrect a launch or consume capacity`, async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const load = f.rt.beads.loadSnapshot; let reads = 0; let calls = 0; let beforeCancel;
  const spawn = f.host.sessions.spawn;
  f.host.sessions.spawn = async (...args) => { calls++; return spawn(...args); };
  f.rt.beads.loadSnapshot = async (options) => {
    if (options?.all && ++reads === (phase === 'spawn' ? 2 : 3)) {
      beforeCancel = structuredClone(Object.values(f.doc().reviews)[0]);
      await reviews.cancelReview(f.rt, f.host, f.actor(), { bead_id: 'a', reason: 'Cancel during strict export' });
    }
    return load(options);
  };
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' }), /review|launch/i);
  await reviews.recoverReviews(f.rt, f.host);
  const record = Object.values(f.doc().reviews)[0];
  assert.equal(record.state, 'cancelled');
  assert.equal(record.launchId, beforeCancel.launchId);
  assert.equal(record.reviewerSessionId, null);
  assert.equal(capacity(f.rt).used, 0);
  assert.equal(capacity(f.rt).available, 1);
  if (phase === 'spawn') { assert.equal(calls, 0); assert.equal(Object.keys(f.doc().workerLaunches).length, 0); }
  else { assert.equal(calls, 1); assert.equal(f.doc().workerLaunches[record.launchId].state, 'cancelled'); }
  assert(Object.values(f.doc().bindings).flat().every((b) => !b.active));
});

for (const phase of ['spawn', 'gate']) test(`reviewer ${phase} rechecks requester authority after its strict read`, async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const load = f.rt.beads.loadSnapshot; let reads = 0; let calls = 0;
  const spawn = f.host.sessions.spawn;
  f.host.sessions.spawn = async (...args) => { calls++; return spawn(...args); };
  f.rt.beads.loadSnapshot = async (options) => {
    if (options?.all && ++reads === (phase === 'spawn' ? 2 : 3)) f.doc().cells.cell.queenSessionId = 'replacement';
    return load(options);
  };
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' }), /queen|coordinator/);
  const record = Object.values(f.doc().reviews)[0];
  assert.equal(record.reviewerSessionId, null);
  if (phase === 'spawn') { assert.equal(calls, 0); assert.equal(Object.keys(f.doc().workerLaunches).length, 0); }
  else assert.notEqual(f.doc().workerLaunches[record.launchId].claimStarted, true);
});

test('a completed review at the admission/binding boundary leaves no uncertain reservation', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  const mutate = f.rt.metadata.mutate; let completed = false;
  f.rt.metadata.mutate = (fn) => {
    const result = mutate(fn);
    if (!completed && f.doc().workerLaunches[out.launch_id].state === 'binding') {
      completed = true;
      mutate((d) => { d.reviews[out.review_id].state = 'approved'; });
    }
    return result;
  };
  const result = await workers.workerLaunchContext({ sid: out.session_id, task: { id: 'task' }, reason: 'resume', host: f.host });
  assert.match(result?.refuse || '', /reviewer|review/);
  assert.equal(f.doc().reviews[out.review_id].state, 'approved');
  assert.equal(capacity(f.rt).used, 0);
});

test('cancellation after reservation but before dispatch prevents the host spawn', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const mutate = f.rt.metadata.mutate; let cancel; let calls = 0;
  const spawn = f.host.sessions.spawn;
  f.host.sessions.spawn = async (...args) => { calls++; return spawn(...args); };
  f.rt.metadata.mutate = (fn) => {
    const result = mutate(fn);
    if (!cancel && Object.values(f.doc().workerLaunches).some((l) => l.state === 'reserved')) {
      cancel = reviews.cancelReview(f.rt, f.host, f.actor(), { bead_id: 'a', reason: 'Cancel before dispatch' });
    }
    return result;
  };
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' }), /cancelled/);
  await cancel;
  assert.equal(calls, 0);
  assert.equal(Object.values(f.doc().workerLaunches)[0].state, 'cancelled');
  assert.equal(capacity(f.rt).used, 0);
});

test('authority lost after reservation retires a definitely undispatched launch without uncertainty', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const mutate = f.rt.metadata.mutate; let changed = false; let calls = 0;
  f.host.sessions.spawn = async () => { calls++; throw new Error('must not dispatch'); };
  f.rt.metadata.mutate = (fn) => {
    const result = mutate(fn);
    if (!changed && Object.values(f.doc().workerLaunches).some((l) => l.state === 'reserved')) {
      changed = true; mutate((d) => { d.cells.cell.queenSessionId = 'replacement'; });
    }
    return result;
  };
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' }), /queen|coordinator/);
  assert.equal(calls, 0);
  assert.equal(Object.values(f.doc().workerLaunches)[0].state, 'refused');
  assert.equal(Object.values(f.doc().reviews)[0].state, 'requested');
});

test('worker reservation publishes capacity before an asynchronous launch completes', async () => {
  const f = fixture();
  const observations = [];
  f.rt.changed = () => observations.push(capacity(f.rt).used);
  let enter, fail;
  const entered = new Promise(resolve => { enter = resolve; });
  f.host.sessions.spawn = () => { enter(); return new Promise((resolve, reject) => { fail = reject; }); };
  const pending = workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' }).catch(e => e);
  await entered;
  const duringLaunch = [...observations];
  fail(new Error('synthetic uncertain launch'));
  await pending;
  assert.ok(duringLaunch.includes(1), 'the reserved slot is broadcast while spawn is still pending');
});

test('a pending claim publishes its reserved slot before the Beads write completes', async () => {
  const f = fixture();
  const observations = [];
  f.rt.changed = () => observations.push(capacity(f.rt).used);
  let enter, fail;
  const entered = new Promise(resolve => { enter = resolve; });
  f.rt.beads.claim = () => { enter(); return new Promise((resolve, reject) => { fail = reject; }); };
  const pending = claimBead(f.rt, f.actor(), { bead_id: 'a' }).catch(e => e);
  await entered;
  const duringClaim = [...observations];
  fail(new Error('synthetic failed claim'));
  await pending;
  assert.ok(duringClaim.includes(1), 'the claim reservation is broadcast before its write finishes');
});

import { resolveCaller } from '../server/access.js';
import { buildContext } from './helpers/tools.mjs';
function statusFixture() {
  const f = fixture(0);
  f.board.set('worker', { sessionId: 'worker', taskId: 'task', status: 'working' });
  f.board.set('coordinator', { sessionId: 'coordinator', taskId: 'task', status: 'working' });
  f.doc().bindings.cell = [{ sessionId: 'coordinator', beadId: 'b', role: 'coordinator', active: true }];
  f.rt.beads.update = async (id, patch, who, check) => {
    check?.({ issues: Object.values(f.live), errors: [] });
    if (patch.status !== undefined) f.live[id].status = patch.status;
    if (patch.nextAction !== undefined) f.live[id].metadata.hive_next_action = patch.nextAction;
    if (patch.waitingFor !== undefined) f.live[id].metadata.hive_waiting_for = patch.waitingFor;
  };
  return f;
}

function externalFixture() {
  const f = fixture(1);
  f.rt.beads.createMany = async ({ nodes, edges }) => {
    const ids = Object.fromEntries(nodes.map(n => [n.key, n.key]));
    for (const n of nodes) f.live[n.key] = raw(n.key, n.parentId || ids[n.parentKey], { title: n.title, metadata: { hive_kind: n.kind }, status: n.status || 'open' });
    for (const e of edges) f.live[e.fromId || ids[e.fromKey]].dependencies.push({ type: e.type, issue_id: e.fromId || ids[e.fromKey], depends_on_id: e.toId || ids[e.toKey] });
    return { ids };
  };
  f.rt.beads.update = async (id, patch, who, check) => {
    check?.({ issues: Object.values(f.live), errors: [] });
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'kind') f.live[id].metadata.hive_kind = value;
      else if (key === 'evidence') f.live[id].metadata.hive_evidence = value;
      else f.live[id][key] = value;
    }
  };
  f.rt.beads.close = async id => { f.live[id].status = 'closed'; };
  f.addExternal = async () => {
    await createBeads(f.rt, f.actor(), { beads: [{ ref: 'outside', kind: 'external', title: 'Teammate PR approved', parent: 'ws' }], links: [{ dependent: 'a', prerequisite: 'outside', type: 'blocks' }] });
  };
  return f;
}

for (const caller of ['queen', 'coordinator']) {
  for (const status of ['deferred']) {
    for (const assignee of [null, 'aw:worker']) {
      test(`${caller} can mark ${assignee ? 'worker-owned' : 'unclaimed'} work ${status} without changing its claim`, async () => {
        const f = statusFixture();
        f.live.a.assignee = assignee;
        f.live.a.status = assignee ? 'in_progress' : 'open';
        await f.rt.snapshots.refresh();
        const bindings = structuredClone(f.doc().bindings);
        await updateBead(f.rt, resolveCaller(f.rt, f.host, caller), { bead_id: 'a', status, resume_review_at: '2099-01-01', waiting_for: 'External prerequisite' });
        assert.equal(f.live.a.status, status);
        assert.equal(f.live.a.assignee, assignee);
        assert.deepEqual(f.doc().bindings, bindings);
      });
    }
  }
}

for (const caller of ['queen', 'coordinator', 'worker']) {
  test(`${caller} still needs a claim to start work`, async () => {
    const f = statusFixture();
    for (const status of ['open', 'deferred', 'deferred']) {
      f.live.a.status = status;
      await f.rt.snapshots.refresh();
      await assert.rejects(updateBead(f.rt, resolveCaller(f.rt, f.host, caller), { bead_id: 'a', status: 'in_progress' }), /Claim .*before starting work/);
      assert.equal(f.live.a.status, status);
      assert.equal(f.live.a.assignee, null);
    }
  });

  test(`${caller} cannot update another cell's work`, async () => {
    const f = statusFixture();
    await f.rt.snapshots.refresh();
    for (const status of ['deferred']) {
      await assert.rejects(updateBead(f.rt, resolveCaller(f.rt, f.host, caller), { bead_id: 'c', status }), /do not take part/);
      assert.equal(f.live.c.status, 'open');
    }
  });
}

test('context attention includes only work with open prerequisites in its cell', async t => {
  const f = withAttachmentStorage(t, statusFixture());
  f.live.root.metadata.hive_waiting_for = 'Goal prerequisite';
  f.live.a.metadata.hive_waiting_for = 'External prerequisite';
  f.live.b.status = 'deferred';
  f.live.b.assignee = 'aw:worker';
  f.live.b.metadata.hive_waiting_for = 'Dependency';
  f.live.parked = raw('parked', 'root', { status: 'deferred', metadata: { hive_kind: 'work', hive_waiting_for: 'Later' } });
  f.live.active = raw('active', 'root', { status: 'in_progress', assignee: 'aw:worker', metadata: { hive_kind: 'work', hive_waiting_for: 'Build running' } });
  f.live.empty = raw('empty');
  f.live.closed = raw('closed', 'root', { status: 'closed', metadata: { hive_waiting_for: 'Old wait' } });
  f.live.c.metadata.hive_waiting_for = 'Other cell';
  for (const id of ['root', 'a', 'b', 'parked', 'active']) f.live[id].dependencies.push({ issue_id: id, depends_on_id: 'empty', type: 'blocks' });
  const out = await buildContext(f.rt, f.host, resolveCaller(f.rt, f.host, 'worker'));
  assert.deepEqual(out.attention.waiting_beads.toSorted((a, b) => a.bead_id.localeCompare(b.bead_id)), [
    { bead_id: 'root', title: 'root', status: 'open', owner_session_id: null, waiting_for: 'Goal prerequisite' },
    { bead_id: 'a', title: 'a', status: 'open', owner_session_id: null, waiting_for: 'External prerequisite' },
    { bead_id: 'b', title: 'b', status: 'deferred', owner_session_id: 'worker', waiting_for: 'Dependency' },
    { bead_id: 'parked', title: 'parked', status: 'deferred', owner_session_id: null, waiting_for: 'Later' },
    { bead_id: 'active', title: 'active', status: 'in_progress', owner_session_id: 'worker', waiting_for: 'Build running' },
  ].toSorted((a, b) => a.bead_id.localeCompare(b.bead_id)));
});

test('external prerequisite blocks real work until the queen closes it', async () => {
  const f = externalFixture();
  await f.addExternal();
  assert.equal(f.rt.snapshots.graph.beads.outside.kind, 'external');
  assert.deepEqual(waitingOn(f.rt, 'a'), ['outside']);
  assert.deepEqual(readyBeads(f.rt, f.actor(), {}).ready.map(b => b.bead_id), ['b']);
  const hive = { ...f.rt.snapshots.graph, cells: { cell: {} } };
  const tile = beadTile({ hive, graph: { sessions: [] } }, hive.beads.a, { cellId: 'cell', layout: { groupHeads: [], parentHead: {}, halo: {} } }, new Map());
  assert.equal(tile.mark.kind, 'waiting');
  await finishBead(f.rt, f.actor(), { bead_id: 'outside', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'Approval received' });
  await f.rt.snapshots.refresh();
  assert.deepEqual(waitingOn(f.rt, 'a'), []);
  assert.ok(readyBeads(f.rt, f.actor(), {}).ready.some(b => b.bead_id === 'a'));
  hive.beads = f.rt.snapshots.graph.beads;
  assert.equal(beadTile({ hive, graph: { sessions: [] } }, hive.beads.a, { cellId: 'cell', layout: { groupHeads: [], parentHead: {}, halo: {} } }, new Map()).mark, null);
});

test('external prerequisites refuse claims and worker launches before dispatch', async () => {
  const f = externalFixture();
  await f.addExternal();
  let spawned = false;
  f.host.sessions.spawn = async () => { spawned = true; };
  await assert.rejects(claimBead(f.rt, f.actor(), { bead_id: 'outside' }), /external.*(claim|work)/i);
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'outside', intent: 'build' }), /external.*(claim|work)/i);
  assert.equal(spawned, false);
  assert.equal(f.live.outside.assignee, null);
  assert.deepEqual(f.doc().workerLaunches, {});
});

test('external kind read at the claim fence refuses a stale work claim', async () => {
  const f = externalFixture();
  f.live.a.metadata.hive_kind = 'external';
  await assert.rejects(claimBead(f.rt, f.actor(), { bead_id: 'a' }), /external.*(claim|work)/i);
  assert.equal(f.live.a.assignee, null);
});

test('legacy external claims and reservations never consume work capacity', async () => {
  const f = externalFixture();
  await f.addExternal();
  f.live.outside.status = 'in_progress';
  f.live.outside.assignee = 'aw:legacy';
  f.rt.metadata.mutate(d => {
    d.workerLaunches.old = { state: 'uncertain', beadId: 'outside' };
    d.operations.old = { kind: 'claim', state: 'pending', intent: { beadId: 'outside' } };
    d.reviews.old = { state: 'in_review', workBeadId: 'outside' };
  });
  await f.rt.snapshots.refresh();
  assert.equal(capacity(f.rt, undefined, { reserve: ['outside'] }).used, 0);
  await claimBead(f.rt, f.actor(), { bead_id: 'b' });
  await f.rt.snapshots.refresh();
  assert.equal(capacity(f.rt).used, 1);
  assert.equal(tracking.isUntracked(f.host, f.rt.snapshots.graph, f.rt.snapshots.graph.beads.outside), false);
});

test('claimed or reserved work cannot be converted to an external prerequisite', async () => {
  const f = externalFixture();
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', kind: 'external' }), /external|release/i);
  f.rt.metadata.mutate(d => { d.workerLaunches.pending = { state: 'reserved', beadId: 'b' }; });
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'b', kind: 'external' }), /external|reserved/i);
  assert.equal(f.live.a.metadata.hive_kind, 'work');
  assert.equal(f.live.b.metadata.hive_kind, 'work');
});

for (const state of ['pending', 'uncertain', 'partial']) test(`${state} claim reservation prevents external conversion until reconciled`, async () => {
  const f = externalFixture();
  const operation = { id: 'unsettled-claim', kind: 'claim', state, cellId: 'cell', actor: 'aw:queen', beadIds: ['a'], createdAt: 1, updatedAt: 1, intent: { beadId: 'a', assignee: 'aw:queen' } };
  f.rt.metadata.mutate(d => { d.operations[operation.id] = operation; });
  const before = capacity(f.rt);
  assert.equal(before.used, 1);
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', kind: 'external' }), /claim|reconcil|settle/i);
  await f.rt.snapshots.refresh();
  assert.equal(f.live.a.metadata.hive_kind, 'work');
  assert.equal(f.rt.snapshots.graph.beads.a.kind, 'work');
  assert.deepEqual(capacity(f.rt), before);
  assert.deepEqual(f.doc().operations[operation.id], operation);
  await assert.rejects(claimBead(f.rt, f.actor(), { bead_id: 'b' }), /limit|capacity/i);
  await reconcileForAgent(f.rt, f.actor(), { op_id: operation.id, verdict: 'not-applied', note: 'Checked the store: the claim was not applied.' });
  assert.equal(f.doc().operations[operation.id].state, 'resolved');
  await updateBead(f.rt, f.actor(), { bead_id: 'a', kind: 'external' });
  await f.rt.snapshots.refresh();
  assert.equal(f.rt.snapshots.graph.beads.a.kind, 'external');
  assert.equal(capacity(f.rt).used, 0);
  await claimBead(f.rt, f.actor(), { bead_id: 'b' });
});

test('external tile has a labelled bare chain link, dashed rim and normal status priority', () => {
  const external = { id: 'outside', title: 'Vendor approval', kind: 'external', status: 'open' };
  assert.equal(primaryKind(external, [], []), 'external');
  assert.equal(markWords('external', external), 'External prerequisite');
  assert.equal(primaryKind({ ...external, status: 'closed', outcome: 'done' }, [], []), 'done');
  assert.equal(primaryKind(external, ['prereq'], []), 'waiting');
  const hive = { cells: { cell: {} }, beads: { outside: external }, edges: [] };
  const tile = beadTile({ hive, graph: { sessions: [] } }, external, { cellId: 'cell', layout: { groupHeads: [], parentHead: {}, halo: {} } }, new Map());
  assert.match(tile.ariaLabel, /External/);
  assert.match(tile.title, /External/);
  const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.hive-kind-external \.hive-hex-rim\s*\{[^}]*stroke-dasharray:/);
  const source = fs.readFileSync(new URL('../public/hex-grid.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '').replaceAll('export ', '');
  const mark = vm.runInNewContext(`${source}\nprimaryMark('external', 'External')`, { h: (tag, attrs, ...children) => ({ tag, attrs, children }), document: undefined });
  assert.equal(mark.children[1], null);
  assert.match(fs.readFileSync(new URL('../public/cell-view.js', import.meta.url), 'utf8'), /swatch\('is-external', 'External'\)/);
});

test('External key swatch has six clear vertices without changing other swatches', () => {
  const source = fs.readFileSync(new URL('../public/cell-view.js', import.meta.url), 'utf8').replace(/^import [\s\S]*?;\n/gm, '').replaceAll('export ', '');
  const tree = vm.runInNewContext(`${source}\nlegend()`, { hexPath, primaryMark: () => null, h: (tag, attrs, ...children) => ({ tag, attrs, children }) });
  const nodes = [];
  const visit = value => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') { nodes.push(value); visit(value.children); }
  };
  visit(tree);
  const swatch = kind => nodes.find(n => n.attrs?.class === `hive-legend-hex ${kind}`).children[0];
  assert.equal(swatch('is-external').tag, 'svg:polygon');
  assert.equal(swatch('is-external').attrs.points.trim().split(/\s+/).length, 6);
  assert.equal(swatch('is-done').tag, 'svg:path');
  assert.equal(swatch('is-group').tag, 'svg:path');
});

test('a refused claim tells the worker to raise hive_request_input to the queen', async () => {
  const f = fixture();
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  await assert.rejects(claimBead(f.rt, f.actor(), { bead_id: 'b' }), /hive_request_input/);
});

test('deferring takes a review date or prerequisite, validates them and clears them on leaving deferred', async () => {
  const f = fixture(8);
  const patches = [];
  f.rt.beads.update = async (id, patch, who, check) => { check?.({ issues: Object.values(f.live), errors: [] }); patches.push(patch); };
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'deferred', resume_review_at: '2026-12-01', resume_after_bead: 'b' });
  assert.deepEqual(patches.at(-1).resume, { reviewAt: '2026-12-01T00:00:00.000Z', afterBead: 'b' });
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'deferred', resume_review_at: 'soon' }), /date/);
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'deferred', resume_review_at: '1' }), /date/);
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'deferred', resume_after_bead: 'nope' }), /does not exist/);
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'deferred', resume_after_bead: 'a' }), /itself/);
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'open', resume_review_at: '2026-12-01' }), /deferred/);
  f.live.a.status = 'deferred'; f.live.a.metadata.hive_resume = JSON.stringify({ reviewAt: '2026-12-01T00:00:00.000Z', afterBead: 'b' });
  await f.rt.snapshots.refresh();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', resume_review_at: '' });
  assert.deepEqual(patches.at(-1).resume, { afterBead: 'b' });
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'open' });
  assert.equal(patches.at(-1).resume, '');
  f.live.a.status = 'in_progress'; delete f.live.a.metadata.hive_resume; await f.rt.snapshots.refresh();
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'deferred' }), /structured/);
  const { normalizeIssue } = await import('../server/bead-model.js');
  assert.equal(normalizeIssue(f.live.a).resume, null);
  assert.equal(normalizeIssue(f.live.b).resume, null);
});

function guardedUpdate(f) {
  f.rt.beads.update = async (id, patch, who, check) => {
    const guard = check?.({ issues: Object.values(f.live), errors: [] });
    if (guard && (f.live[id].assignee !== guard.assignee || f.live[id].status !== guard.status)) throw Object.assign(new Error('guard'), { code: 'conflict' });
    Object.assign(f.live[id], { title: patch.title ?? f.live[id].title });
    f.live[id].updated_at = `t${Date.now()}${Math.random()}`;
    f.calls = [...(f.calls || []), { id, patch, who }];
  };
}

test('the queen edits text fields and evidence on a held and an unclaimed bead without claiming', async () => {
  const f = fixture(8); guardedUpdate(f);
  f.live.a.assignee = 'aw:worker'; f.live.a.status = 'in_progress';
  await f.rt.snapshots.refresh();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', title: 'Corrected', summary: 's', next_action: 'n', waiting_for: 'w', add_evidence: [{ label: 'note', text: 'x' }] });
  await updateBead(f.rt, f.actor(), { bead_id: 'b', title: 'Corrected b', summary: 's' });
  assert.equal(f.live.a.title, 'Corrected');
  assert.equal(f.live.b.title, 'Corrected b');
  assert.equal(f.live.b.assignee, null);
  assert.equal(f.calls[0].who, 'aw:queen');
});

test('queen text edits plus status in_progress on a worker-held bead', async () => {
  const f = fixture(8); guardedUpdate(f);
  f.live.a.assignee = 'aw:worker'; f.live.a.status = 'deferred';
  await f.rt.snapshots.refresh();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', title: 'Corrected', summary: 's', status: 'in_progress' });
  assert.equal(f.live.a.title, 'Corrected');
  f.live.b.status = 'open';
  await f.rt.snapshots.refresh();
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'b', title: 'Corrected', status: 'in_progress' }), /Claim b with hive_claim_bead before starting work.*status/s);
  assert.equal(f.live.b.title, 'b', 'a refused update changes none of its fields');
});

test('expected_updated_at refuses a stale edit and accepts a current one; omitting it overwrites as before', async () => {
  const f = fixture(8); guardedUpdate(f);
  f.live.a.updated_at = '2026-11-12T10:00:00Z';
  await f.rt.snapshots.refresh();
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', title: 'Stale', expected_updated_at: '2026-11-12T09:00:00Z' }), /changed since/i);
  assert.equal(f.live.a.title, 'a');
  await updateBead(f.rt, f.actor(), { bead_id: 'a', title: 'Current', expected_updated_at: '2026-11-12T10:00:00Z' });
  assert.equal(f.live.a.title, 'Current');
  await updateBead(f.rt, f.actor(), { bead_id: 'a', title: 'Unguarded' });
  assert.equal(f.live.a.title, 'Unguarded');
});

async function dormantWorker(f) {
  await dispatchFixture(f);
  const out = await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' });
  return out;
}
const restore = (f) => workers.workerLaunchContext({ sid: 'worker-1', task: { id: 'task' }, reason: 'resume', host: f.host });

for (const holder of ['aw:worker-1', 'aw:replacement', null]) test(`archived restore refuses with recovery steps (claim holder: ${holder})`, async () => {
  const f = fixture(2);
  await dormantWorker(f);
  f.board.get('worker-1').archived = true;
  f.live.a.assignee = holder;
  await f.rt.snapshots.refresh();
  const before = structuredClone(f.doc());
  const result = await restore(f);
  assert.match(result?.refuse || '', /Archived Hive worker worker-1 cannot be restored safely/);
  assert.ok(result.refuse.includes(`Cell a; last known claim holder: ${holder || 'none'}`));
  assert.match(result.refuse, /hive_context.*hive_release_bead.*bead_id: a, force: true.*reason.*hive_spawn_worker/);
  assert.doesNotMatch(result.refuse, /Restore this archived worker before launching it/);
  assert.equal(f.live.a.assignee, holder);
  assert.equal(f.board.get('worker-1').archived, true);
  assert.deepEqual(f.doc(), before);
});

for (const reason of ['spawn', 'dispatch', 'message', 'snooze-wake', 'headless', 'resume']) test(`archived startup remains refused for ${reason}`, async () => {
  const f = fixture(2);
  f.host.version = '1.95.0';
  await dormantWorker(f);
  f.board.get('worker-1').archived = true;
  const before = structuredClone(f.doc());
  const result = await workers.workerLaunchContext({ sid: 'worker-1', task: { id: 'task' }, reason, host: f.host });
  assert.ok(result?.refuse);
  assert.equal(f.live.a.assignee, 'aw:worker-1');
  assert.deepEqual(f.doc(), before);
});

test('restore accepts a worker whose launch bead is closed but who holds another open claim', async () => {
  const f = fixture(2);
  await dormantWorker(f);
  f.live.b.assignee = 'aw:worker-1'; f.live.b.status = 'in_progress';
  f.live.a.status = 'closed'; f.live.a.assignee = null;
  const result = await restore(f);
  assert.equal(result?.refuse, undefined);
  assert.equal(f.live.b.assignee, 'aw:worker-1');
  assert(Object.values(f.doc().bindings).flat().some((x) => x.sessionId === 'worker-1' && x.beadId === 'b' && x.active));
});

test('restore refuses a worker whose launch bead is closed and who holds no open claim', async () => {
  const f = fixture(2);
  await dormantWorker(f);
  f.live.a.status = 'closed'; f.live.a.assignee = null;
  assert.match((await restore(f))?.refuse || '', /missing or closed/);
});

test('restore ignores a closed claim and an open launch bead is unchanged', async () => {
  const f = fixture(2);
  await dormantWorker(f);
  f.live.b.assignee = 'aw:worker-1'; f.live.b.status = 'closed';
  f.live.a.status = 'closed'; f.live.a.assignee = null;
  assert.match((await restore(f))?.refuse || '', /missing or closed/);
  f.live.a.status = 'in_progress'; f.live.a.assignee = 'aw:worker-1';
  assert.equal((await restore(f))?.refuse, undefined);
  assert(Object.values(f.doc().bindings).flat().some((x) => x.sessionId === 'worker-1' && x.beadId === 'a' && x.active));
});

test('a refused restore names the claim the worker holds and how to clear it', async () => {
  const f = fixture(2);
  await dormantWorker(f);
  f.live.b.assignee = 'aw:worker-1'; f.live.b.status = 'in_progress';
  f.live.a.status = 'closed'; f.live.a.assignee = null;
  f.doc().workerLaunches.rival = { id: 'rival', cellId: 'cell', taskId: 'task', beadId: 'b', state: 'reserved', sessionId: null };
  const refuse = (await restore(f))?.refuse || '';
  assert.match(refuse, /holds an open claim on b/);
  assert.match(refuse, /release it or hand it over/);
});

test('restore ignores a claim held in another cell even when it sorts first', async () => {
  const f = fixture(3);
  await dormantWorker(f);
  f.live['0x'] = raw('0x', 'other-root', { assignee: 'aw:worker-1', status: 'in_progress' });
  f.live.b.assignee = 'aw:worker-1'; f.live.b.status = 'in_progress';
  f.live.a.status = 'closed'; f.live.a.assignee = null;
  assert.equal((await restore(f))?.refuse, undefined);
  assert(Object.values(f.doc().bindings).flat().some((x) => x.sessionId === 'worker-1' && x.beadId === 'b' && x.active));
});

test('restore prefers the held bead that already has an active binding', async () => {
  const f = fixture(3);
  await dormantWorker(f);
  f.live.b.assignee = 'aw:worker-1'; f.live.b.status = 'in_progress';
  f.live.d = raw('d', 'root', { assignee: 'aw:worker-1', status: 'in_progress' });
  f.doc().bindings.cell.push({ id: 'bind-d', sessionId: 'worker-1', beadId: 'd', role: 'worker', active: true });
  f.live.a.status = 'closed'; f.live.a.assignee = null;
  assert.equal((await restore(f))?.refuse, undefined);
  assert.equal(f.live.d.assignee, 'aw:worker-1');
});

test('a restore cannot re-take a held bead the queen released after the snapshot', async () => {
  const f = fixture(2);
  await dormantWorker(f);
  f.live.b.assignee = 'aw:worker-1'; f.live.b.status = 'in_progress';
  f.live.a.status = 'closed'; f.live.a.assignee = null;
  const claim = f.rt.beads.claim;
  f.rt.beads.claim = async (...args) => { f.live.b.assignee = null; f.live.b.status = 'open'; return claim(...args); };
  assert.match((await restore(f))?.refuse || '', /no longer held/);
  assert.equal(f.live.b.assignee, null);
});

test('a restore whose launch bead went to another worker names the claim it still holds', async () => {
  const f = fixture(2);
  await dormantWorker(f);
  f.live.b.assignee = 'aw:worker-1'; f.live.b.status = 'in_progress';
  f.live.a.assignee = 'aw:worker-9';
  assert.equal((await restore(f))?.refuse, undefined);
  assert(Object.values(f.doc().bindings).flat().some((x) => x.sessionId === 'worker-1' && x.beadId === 'b' && x.active));
  assert.equal(f.live.a.assignee, 'aw:worker-9');
});

import { setReviewPolicy, reviewPolicy } from '../server/review-policy.js';
import { attachmentsFor, deriveActivity } from '../server/bead-sessions.js';
import { bindSession } from '../server/ops.js';

function holderFixture(builderAgent = 'codex', limit = 2) {
  const f = fixture(limit); reviewFixture(f);
  f.board.set('builder', { sessionId: 'builder', taskId: 'task', status: 'working', agent: builderAgent });
  f.board.set('other', { sessionId: 'other', taskId: 'task', status: 'working', agent: 'claude' });
  f.live.a.assignee = 'aw:builder'; f.live.a.status = 'in_progress';
  f.rt.snapshots.graph = buildGraph(Object.values(f.live));
  f.sent = []; f.host.deliver = async (sid, text) => { f.sent.push({ sid, text }); return { mode: 'live' }; };
  f.launched = [];
  f.worker = (sid) => ({ sessionId: sid, cell: f.doc().cells.cell, role: 'worker', cells: [{ cell: f.doc().cells.cell, role: 'worker' }] });
  return f;
}
async function launchRecording(f) {
  await dispatchFixture(f);
  const spawn = f.host.sessions.spawn;
  f.host.sessions.spawn = async (opts) => { f.launched.push(opts); const out = await spawn(opts); const s = f.board.get(out.sessionId); s.agent = opts.agent; s.model = opts.model; s.effort = opts.effort; return out; };
}

test('the claim holder spawns its own review on the policy, ignoring its own model choice, and the queen is told', async () => {
  const f = holderFixture('codex'); await launchRecording(f);
  const out = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review', agent: 'codex', model: 'weak', effort: 'low' });
  assert.deepEqual([f.launched[0].agent, f.launched[0].model, f.launched[0].effort], ['claude', 'opus', 'medium']);
  assert.equal(out.policy.sameProvider, false);
  assert.equal(f.doc().reviews[out.review_id].requestedBy, 'builder');
  assert.equal(f.live.a.assignee, 'aw:builder');
  assert(f.sent.some((m) => m.sid === 'queen' && /Review session .* started on a/.test(m.text)));
});

test('a Claude builder gets the secondary reviewer; when neither differs the primary is used and sameProvider is recorded', async () => {
  const f = holderFixture('claude'); await launchRecording(f);
  const out = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review' });
  assert.deepEqual([f.launched[0].agent, f.launched[0].model], ['codex', 'gpt-6.1-sol']);
  assert.equal(out.policy.sameProvider, false);
  const g = holderFixture('claude'); await launchRecording(g);
  g.host.agents = { list: async () => [{ id: 'claude', available: true, models: [{ value: 'opus', efforts: ['medium'] }, { value: 'sonnet', efforts: ['high'] }] }] };
  await setReviewPolicy(g.rt, { cellId: 'cell', policy: { secondary: { agent: 'claude', model: 'sonnet', effort: 'high' } } });
  const same = await reviews.requestReview(g.rt, g.host, g.worker('builder'), { bead_id: 'a', intent: 'review' });
  assert.equal(g.launched[0].model, 'opus');
  assert.equal(same.policy.sameProvider, true);
  assert.equal(g.doc().reviews[same.review_id].policy.sameProvider, true);
});

test('non-holders cannot spawn reviews or helpers and a holder cannot spawn another work session', async () => {
  const f = holderFixture(); await launchRecording(f);
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.worker('other'), { bead_id: 'a', intent: 'review' }), /queen|coordinator|attach/);
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.worker('other'), { bead_id: 'a', intent: 'help' }, { role: 'investigator' }), /own cell|queen|coordinator|attach/);
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'more' }), /queen|coordinator/);
  assert.equal(f.launched.length, 0);
});

test('queen overrides need an override_reason, recorded on the review; terra is refused everywhere', async () => {
  const f = holderFixture(); await launchRecording(f);
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review', model: 'sonnet' }), /override_reason/);
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review', model: 'gpt-6-terra', override_reason: 'x' }), /Terra/);
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review', model: 'sonnet', override_reason: 'cheaper check' });
  assert.equal(f.launched[0].model, 'sonnet');
  assert.equal(f.doc().reviews[out.review_id].policy.overrideReason, 'cheaper check');
  await assert.rejects(setReviewPolicy(f.rt, { cellId: 'cell', policy: { primary: { agent: 'codex', model: 'gpt-5.6-terra', effort: 'high' } } }), /Terra/);
  assert.equal(reviewPolicy(f.doc().cells.cell).primary.model, 'opus');
});

for (const launcher of ['builder', 'queen']) test(`${launcher} launches a bound helper sharing the holder slot`, async () => {
  const f = holderFixture('codex', 1); await launchRecording(f);
  const used = capacity(f.rt).used;
  const { spawnWorkerTool } = await import('./helpers/tools.mjs');
  const response = await spawnWorkerTool.handler({ host: f.host, caller: launcher }, { bead_id: 'a', intent: 'Check the feature', role: 'helper', agent: 'claude', model: 'opus' });
  assert.equal(response.isError, undefined, JSON.stringify(response));
  const launch = Object.values(f.doc().workerLaunches).find(l => l.role === 'investigator');
  assert.ok(launch);
  assert.equal(f.live.a.assignee, 'aw:builder');
  assert.equal(capacity(f.rt).used, used);
  assert.equal(f.launched[0].taskId, 'task');
  assert.match(f.launched[0].intent, /You are a helper on Hive cell/);
  assert.match(f.launched[0].intent, /cannot claim cells/);
  const { attachmentsFor } = await import('../server/bead-sessions.js');
  assert.ok(attachmentsFor(f.rt, f.host, 'a').some(a => a.session_id === launch.sessionId && a.role === 'helper' && a.live));
  const { ungovernedDescendants, reconcileInactiveBindings } = await import('../server/tracking.js');
  f.host.sessions.list = () => [...f.board.values()];
  f.board.get(launch.sessionId).spawnedBy = launcher;
  assert.deepEqual(ungovernedDescendants(f.rt, f.host, f.doc().cells.cell), []);

  const helper = f.worker(launch.sessionId);
  await assert.rejects(claimBead(f.rt, helper, { bead_id: 'b' }), /helper/i);
  await assert.rejects(workers.spawnWorker(f.rt, f.host, helper, { bead_id: 'a', intent: 'delegate' }, { role: 'investigator' }), /helper|queen|attach/i);
  await assert.rejects(reviews.reviewVerdict(f.rt, f.host, helper, { bead_id: 'a', verdict: 'approved', summary: 'ok' }), /review/i);
  f.live.a.status = 'closed';
  f.live.a.closed_at = new Date(1000).toISOString();
  await f.rt.snapshots.refresh();
  const session = f.board.get(launch.sessionId);
  Object.assign(session, { status: 'idle', lastActivity: 1000 });
  const { syncCloseouts } = await import('../server/closeouts.js');
  syncCloseouts(f.rt, f.host);
  assert.ok(Object.values(f.doc().closeouts).some(c => c.sessionId === launch.sessionId && c.state === 'pending' && c.beadIds.includes('a')));
  session.archived = true;
  reconcileInactiveBindings(f.rt, f.host);
  assert.ok(attachmentsFor(f.rt, f.host, 'a').some(a => a.session_id === launch.sessionId && a.role === 'helper' && !a.live && a.ended_at));

});

test('the queen restores a dropped reviewer to its own open review without cancelling it', async () => {
  const f = holderFixture('claude');
  await launchRecording(f);
  const out = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review' });
  f.rt.metadata.mutate((d) => { for (const b of d.bindings.cell) if (b.sessionId === out.session_id) Object.assign(b, { active: false, unboundBy: 'aw:hive-recovery', unboundBecause: 'Session missing' }); });
  await assert.rejects(reviews.reviewVerdict(f.rt, f.host, f.worker(out.session_id), { bead_id: 'a', verdict: 'approved', summary: 'ok', commit: 'c1' }), /bound reviewer/);
  await assert.rejects(bindSession(f.rt, f.host, f.worker('builder'), { bead_id: 'a', session_id: out.session_id, role: 'review' }), /open review/);
  await assert.rejects(bindSession(f.rt, f.host, f.actor(), { bead_id: 'a', session_id: 'other', role: 'review' }), /open review/);
  const rebound = await bindSession(f.rt, f.host, f.actor(), { bead_id: 'a', session_id: out.session_id, role: 'review' });
  assert.equal(rebound.review_id, out.review_id);
  assert.equal(Object.keys(f.doc().reviews).length, 1);
  assert.equal(f.doc().reviews[out.review_id].state, 'in_review');
  assert(f.doc().bindings.cell.some((b) => b.active && b.sessionId === out.session_id && b.role === 'reviewer' && b.reviewId === out.review_id));
  await reviews.reviewVerdict(f.rt, f.host, f.worker(out.session_id), { bead_id: 'a', verdict: 'approved', summary: 'ok', commit: 'c1' });
  assert.equal(f.doc().reviews[out.review_id].state, 'approved');
});

test('a session started elsewhere is nominated as reviewer by the holder or queen and can give its verdict', async () => {
  const f = holderFixture(); f.board.set('plain', { sessionId: 'plain', taskId: 'task', status: 'working', agent: 'claude' });
  const holder = f.worker('builder');
  await assert.rejects(bindSession(f.rt, f.host, f.worker('other'), { bead_id: 'a', session_id: 'plain', role: 'review' }), /nominate|queen|coordinator/);
  const joined = await bindSession(f.rt, f.host, holder, { bead_id: 'a', session_id: 'plain', role: 'review' });
  assert.equal(joined.role, 'review');
  const rec = f.doc().reviews[joined.review_id];
  assert.equal(rec.state, 'in_review'); assert.equal(rec.reviewerSessionId, 'plain'); assert.equal(rec.policy.joined, true);
  await new Promise((r) => setImmediate(r));
  assert(f.sent.some((m) => m.sid === 'queen' && /joined a/.test(m.text)));
  await assert.rejects(bindSession(f.rt, f.host, holder, { bead_id: 'a', session_id: 'plain', role: 'review' }), /open review/);
  await reviews.reviewVerdict(f.rt, f.host, f.worker('plain'), { bead_id: 'a', verdict: 'changes_requested', summary: 'Fix', commit: 'c1' });
  assert.equal(f.doc().reviews[joined.review_id].state, 'changes_requested');
  assert(f.sent.some((m) => m.sid === 'queen' && /Review verdict on a: changes_requested/.test(m.text)));
});

test('no session can make itself a reviewer, and the holder or anyone who worked on the bead can never review it', async () => {
  const f = holderFixture(); f.board.set('plain', { sessionId: 'plain', taskId: 'task', status: 'working', agent: 'claude' });
  for (const who of [f.worker('other'), f.worker('builder'), f.actor()]) {
    await assert.rejects(bindSession(f.rt, f.host, who, { bead_id: 'a', session_id: who.sessionId, role: 'review' }), /nominate itself/);
  }
  await assert.rejects(bindSession(f.rt, f.host, f.actor(), { bead_id: 'a', session_id: 'builder', role: 'review' }), /own work|worked on/);
  await launchRecording(f);
  f.board.set('helper-s', { sessionId: 'helper-s', taskId: 'task', status: 'working', agent: 'claude' });
  await bindSession(f.rt, f.host, f.worker('builder'), { bead_id: 'a', session_id: 'helper-s', role: 'helper' });
  const helper = { session_id: 'helper-s' };
  await assert.rejects(bindSession(f.rt, f.host, f.worker(helper.session_id), { bead_id: 'a', session_id: helper.session_id, role: 'review' }), /nominate itself/);
  await assert.rejects(bindSession(f.rt, f.host, f.actor(), { bead_id: 'a', session_id: helper.session_id, role: 'review' }), /worked on/);
  assert.equal(Object.values(f.doc().reviews).length, 0);
});

test('a terra session cannot be joined as reviewer, and a padded role still takes the locks and the checks', async () => {
  const f = holderFixture(); f.board.set('terra', { sessionId: 'terra', taskId: 'task', status: 'working', agent: 'codex', model: 'gpt-6-terra' });
  await assert.rejects(bindSession(f.rt, f.host, f.worker('builder'), { bead_id: 'a', session_id: 'terra', role: 'review' }), /Terra/);
  f.board.set('plain', { sessionId: 'plain', taskId: 'task', status: 'working', agent: 'claude' });
  f.live.a.assignee = 'aw:someone-else';
  await assert.rejects(bindSession(f.rt, f.host, f.worker('builder'), { bead_id: 'a', session_id: 'plain', role: ' review ' }), /nominate|queen/);
  f.live.a.assignee = 'aw:builder';
  const ok = await bindSession(f.rt, f.host, f.worker('builder'), { bead_id: 'a', session_id: 'plain', role: ' review ' });
  assert.equal(ok.role, 'review');
});

test('a stale snapshot does not let a former holder attach sessions', async () => {
  const f = holderFixture(); f.board.set('plain', { sessionId: 'plain', taskId: 'task', status: 'working', agent: 'claude' });
  f.live.a.assignee = 'aw:someone-else';
  await assert.rejects(bindSession(f.rt, f.host, f.worker('builder'), { bead_id: 'a', session_id: 'plain', role: 'review' }), /nominate|queen/);
  await assert.rejects(bindSession(f.rt, f.host, f.worker('builder'), { bead_id: 'a', session_id: 'plain', role: 'helper' }), /queen|coordinator/);
});

test('a bead never has two open reviews: a join during an in-flight request is refused one way or the other', async () => {
  const f = holderFixture(); await launchRecording(f); f.board.set('plain', { sessionId: 'plain', taskId: 'task', status: 'working', agent: 'claude' });
  const results = await Promise.allSettled([
    reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review' }),
    bindSession(f.rt, f.host, f.worker('builder'), { bead_id: 'a', session_id: 'plain', role: 'review' }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(Object.values(f.doc().reviews).filter((r) => ['requested', 'in_review'].includes(r.state)).length, 1);
});

test('an unknown builder provider is recorded rather than shown as a different provider', async () => {
  const f = holderFixture(); await launchRecording(f); delete f.board.get('builder').agent;
  const out = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review' });
  assert.equal(out.policy.unknownBuilder, true); assert.equal(out.policy.sameProvider, null);
});

test('joining a review or helper session respects the global work limit', async () => {
  const f = holderFixture('codex', 1); f.board.set('plain', { sessionId: 'plain', taskId: 'task', status: 'working', agent: 'claude' });
  f.live.b.assignee = 'aw:other'; f.live.b.status = 'in_progress'; f.rt.snapshots.graph = buildGraph(Object.values(f.live));
  await assert.rejects(bindSession(f.rt, f.host, f.worker('builder'), { bead_id: 'a', session_id: 'plain', role: 'review' }), /limit/);
  await assert.rejects(bindSession(f.rt, f.host, f.actor(), { bead_id: 'a', session_id: 'plain', role: 'helper' }), /limit/);
});

test('state derives from attached sessions: in review, working, idle; and a re-review is a second session with its own verdict', async () => {
  const f = holderFixture('codex'); await launchRecording(f);
  const cell = f.doc().cells.cell;
  const bead = () => f.rt.snapshots.graph.beads.a;
  assert.equal(deriveActivity(f.rt, f.host, cell, bead()).state, 'working');
  f.board.get('builder').status = 'idle'; f.board.get('builder').lastActivity = Date.now() - 31 * 60000;
  assert.equal(deriveActivity(f.rt, f.host, cell, bead()).state, 'idle');
  const first = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review', commit: 'c1' });
  assert.equal(deriveActivity(f.rt, f.host, cell, bead()).state, 'in_review');
  await reviews.reviewVerdict(f.rt, f.host, f.worker(first.session_id), { bead_id: 'a', verdict: 'changes_requested', summary: 'Fix', commit: 'c1' });
  f.board.get(first.session_id).status = 'exited';
  const second = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 're-review', commit: 'c2' });
  assert.notEqual(second.session_id, first.session_id);
  assert.notEqual(second.review_id, first.review_id);
  await reviews.reviewVerdict(f.rt, f.host, f.worker(second.session_id), { bead_id: 'a', verdict: 'approved', summary: 'Clean', commit: 'c2' });
  assert.equal(f.doc().reviews[first.review_id].state, 'changes_requested');
  assert.equal(f.doc().reviews[second.review_id].state, 'approved');
  const reviewsOn = attachmentsFor(f.rt, f.host, 'a').filter((x) => x.role === 'review');
  assert.deepEqual(reviewsOn.map((x) => [x.round, x.review_state]), [[1, 'changes_requested'], [2, 'approved']]);
  assert.equal(capacity(f.rt).used, 1);
});

test('hive_update_bead warns when it blocks on the human with no open request, and not otherwise', async () => {
  const f = statusFixture();
  const actor = f.actor();
  const humanWait = await updateBead(f.rt, actor, { bead_id: 'a', status: 'deferred', resume_review_at: '2099-01-01', waiting_for: 'Human: choose' });
  assert.match(humanWait.warning, /hive_request_input/);
  await f.rt.snapshots.refresh();
  const bare = await updateBead(f.rt, actor, { bead_id: 'a', waiting_for: '' });
  assert.equal(bare.warning, undefined);
  const reasoned = await updateBead(f.rt, actor, { bead_id: 'a', waiting_for: 'External prerequisite' });
  assert.equal(reasoned.warning, undefined);
  const unrelated = await updateBead(f.rt, actor, { bead_id: 'a', summary: 'Still waiting' });
  assert.equal(unrelated.warning, undefined);
  f.doc().requests = { q: { id: 'q', cellId: 'cell', beadId: 'a', state: 'open' } };
  const asked = await updateBead(f.rt, actor, { bead_id: 'a', waiting_for: 'Human: choose' });
  assert.equal(asked.warning, undefined);
});

test('hive_update_bead warns for next-action human waits but not queen or worker actions', async () => {
  const f = statusFixture();
  const actor = f.actor();
  for (const next_action of ["Browser trials need the human's go-ahead", 'Needs human approval', 'Obtain the human’s decision', "Can't start trials until we get the human's go-ahead", 'Wait for human approval']) {
    const out = await updateBead(f.rt, actor, { bead_id: 'a', next_action });
    assert.match(out.warning, /hive_request_input/, next_action);
  }
  for (const next_action of ['Queen must approve the trials', 'Worker must decide', "Trials do not need the human's approval", '']) {
    const out = await updateBead(f.rt, actor, { bead_id: 'a', next_action });
    assert.equal(out.warning, undefined, next_action);
  }
  f.doc().requests = { q: { id: 'q', cellId: 'cell', beadId: 'a', state: 'open' } };
  const asked = await updateBead(f.rt, actor, { bead_id: 'a', next_action: "Needs the human's approval" });
  assert.equal(asked.warning, undefined);
});

test('hive_update_bead warns from the applied state when updates race', async () => {
  const f = statusFixture();
  const actor = f.actor();
  const [first, second] = await Promise.all([
    updateBead(f.rt, actor, { bead_id: 'a', status: 'deferred', resume_review_at: '2099-01-01', waiting_for: 'Human: choose' }),
    updateBead(f.rt, actor, { bead_id: 'a', waiting_for: '' }),
  ]);
  assert.equal(f.live.a.status, 'deferred');
  assert.equal(second.warning, undefined);
  assert.ok(first);
});

test('refused closed-bead wakes tell the current queen once with the linked PR and session', async () => {
  const f = fixture(2);
  await dormantWorker(f);
  const sent = [];
  const url = 'https://github.com/example/repo/pull/42';
  f.host.links = { get: () => [{ type: 'pr', url }] };
  f.host.deliver = async (id, text) => { sent.push({ id, text }); return { mode: 'live' }; };
  f.live.a.status = 'closed'; f.live.a.assignee = null;
  for (let i = 0; i < 2; i++) assert.match((await restore(f))?.refuse || '', /missing or closed/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 'queen');
  assert.ok(sent[0].text.includes(url));
  assert.match(sent[0].text, /closed.*a|a.*closed/);
  assert.match(sent[0].text, /#session=worker-1/);
  f.doc().cells.cell.queenSessionId = 'queen2';
  await restore(f);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].id, 'queen2');
});

test('a resume refused because another session holds the claim tells the queen once per source, holder and PR', async () => {
  const f = fixture(2);
  await dormantWorker(f);
  const sent = [];
  const pr = (n) => ({ type: 'pr', url: `https://github.com/example/repo/pull/${n}` });
  let links = [pr(42)];
  f.host.links = { get: (sid) => sid === 'worker-1' ? links : [] };
  f.host.deliver = async (id, text) => { sent.push({ id, text }); return { mode: 'live' }; };
  f.live.a.assignee = 'aw:replacement';
  for (let i = 0; i < 2; i++) {
    const out = await restore(f);
    assert.match(out?.refuse || '', /^Hive refused to resume this existing worker session; nothing new was started: .*already claimed by aw:replacement/);
    assert.doesNotMatch(out.refuse, /startup/);
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 'queen');
  assert.ok(sent[0].text.includes('session worker-1') && sent[0].text.includes('session replacement') && sent[0].text.includes(pr(42).url));
  assert.match(sent[0].text, /#session=worker-1/);
  links = [pr(42), pr(43)];
  await restore(f);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].text.includes(pr(43).url));
  assert.ok(!sent[1].text.includes(pr(42).url));
  f.live.a.assignee = 'aw:third';
  await restore(f);
  assert.equal(sent.length, 3);
  assert.ok(sent[2].text.includes('session third') && sent[2].text.includes(pr(42).url) && sent[2].text.includes(pr(43).url));
  await restore(f);
  assert.equal(sent.length, 3);
  assert.equal(f.live.a.assignee, 'aw:third');
});

test('a resume refused while the hierarchy is busy is marked retryable without claiming nothing was retried', async () => {
  const f = fixture(2);
  await dormantWorker(f);
  const load = f.rt.beads.loadSnapshot;
  f.rt.beads.loadSnapshot = async () => { throw Object.assign(new Error('Hive is still catching up with a hierarchy change. It is safe to retry in about 1 second. No action was retried.'), { code: 'busy', hierarchyBusy: true, noWrite: true }); };
  const out = await restore(f);
  assert.equal(out.refuse, 'Hive refused to resume this existing worker session; nothing new was started: Hive is still catching up with a hierarchy change; it is safe to try again in a moment.');
  assert.equal(out.retryable, true);
  f.rt.beads.loadSnapshot = load;
  f.live.a.assignee = 'aw:replacement';
  const other = await restore(f);
  assert.match(other.refuse, /already claimed by aw:replacement/);
  assert.equal(other.retryable, false);
});

const busyError = () => Object.assign(new Error('busy'), { code: 'busy', hierarchyBusy: true, noWrite: true });

function busyOnce(f, launchId, phase) {
  const mutate = f.rt.metadata.mutate;
  const refresh = f.rt.snapshots.refresh;
  const load = f.rt.beads.loadSnapshot;
  const state = { fired: false };
  const restore = () => {
    f.rt.metadata.mutate = mutate;
    f.rt.snapshots.refresh = refresh;
    f.rt.beads.loadSnapshot = load;
    f.rt.snapshots.hierarchyCurrent = true;
  };
  if (phase === 'admission') {
    f.rt.beads.loadSnapshot = async (options) => {
      if (!state.fired && options?.all) { state.fired = true; throw busyError(); }
      return load(options);
    };
    return { state, restore };
  }
  f.rt.metadata.mutate = (fn) => {
    const out = mutate(fn);
    const launch = f.doc().workerLaunches[launchId];
    if (!state.fired && (phase === 'binding' ? launch.state === 'binding' : launch.claimApplied && launch.state === 'binding')) {
      state.fired = true;
      f.rt.snapshots.hierarchyCurrent = false;
      f.rt.snapshots.refresh = async () => { throw busyError(); };
    }
    return out;
  };
  return { state, restore };
}

for (const [role, phase] of [['worker', 'admission'], ['worker', 'binding'], ['worker', 'claimed'], ['reviewer', 'admission'], ['reviewer', 'binding'], ['helper', 'admission'], ['helper', 'binding']]) test(`a ${role} resume refused as busy at ${phase} is retryable and its retry starts the session`, async () => {
  const f = fixture(3);
  let sid;
  if (role === 'reviewer') {
    reviewFixture(f); await dispatchFixture(f);
    sid = (await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' })).session_id;
  } else {
    sid = (await dormantWorker(f)).session_id;
    if (role === 'helper') sid = (await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'help' }, { role: 'investigator' })).session_id;
  }
  const launchId = Object.values(f.doc().workerLaunches).find((l) => l.sessionId === sid).id;
  assert.equal(f.doc().workerLaunches[launchId].role, role === 'helper' ? 'investigator' : role);
  const before = f.doc().workerLaunches[launchId].state;
  const busy = busyOnce(f, launchId, phase);
  const context = { sid, task: { id: 'task' }, reason: 'resume', host: f.host };
  const out = await workers.workerLaunchContext(context);
  assert.equal(busy.state.fired, true);
  assert.equal(out.retryable, true);
  assert.doesNotMatch(out.refuse, /No action was retried/);
  if (phase === 'claimed') assert.equal(f.doc().workerLaunches[launchId].state, 'claimed');
  else {
    assert.match(out.refuse, /safe to try again in a moment/);
    assert.equal(f.doc().workerLaunches[launchId].state, before);
  }
  busy.restore();
  assert.equal(await workers.workerLaunchContext(context), undefined);
  assert.equal(f.doc().workerLaunches[launchId].state, 'launched');
  if (role === 'reviewer') assert.equal(Object.values(f.doc().reviews)[0].state, 'in_review');
  if (role === 'worker') assert.equal(f.live.a.assignee, `aw:${sid}`);
});

test('a first worker dispatch refused as busy is not marked retryable', async () => {
  const f = fixture(2);
  await dispatchFixture(f);
  let refusal;
  f.host.sessions.spawn = async (options) => {
    workers.workerBeforeDispatch({ sessionId: 'worker-1', ext: options.ext.hive, host: f.host });
    f.rt.beads.loadSnapshot = async () => { throw busyError(); };
    refusal = await workers.workerLaunchContext({ sid: 'worker-1', task: { id: 'task' }, reason: 'spawn', host: f.host });
    throw new Error(refusal.refuse);
  };
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' }), /safe to try again/);
  assert.equal(refusal.retryable, false);
});

test('a claimed-elsewhere refusal without PR links, or on first dispatch, sends nothing and keeps the startup wording', async () => {
  const f = fixture(2);
  await dormantWorker(f);
  const sent = [];
  f.host.links = { get: () => [] };
  f.host.deliver = async (...args) => { sent.push(args); return { mode: 'live' }; };
  f.live.a.assignee = 'aw:replacement';
  assert.match((await restore(f))?.refuse || '', /^Hive refused to resume this existing worker session/);
  assert.match((await workers.workerLaunchContext({ sid: 'worker-1', task: { id: 'task' }, reason: 'restore', host: f.host }))?.refuse || '', /^Hive refused to restore this existing worker session; nothing new was started: /);
  f.host.links = { get: () => [{ type: 'pr', url: 'https://github.com/example/repo/pull/42' }] };
  assert.match((await workers.workerLaunchContext({ sid: 'worker-1', task: { id: 'task' }, reason: 'dispatch', host: f.host }))?.refuse || '', /^Hive refused worker startup: /);
  assert.equal(sent.length, 0);
});

test('uncertain refused-wake delivery is recorded once and does not mask the refusal', async () => {
  const f = fixture(2); const out = await dormantWorker(f); let attempts = 0;
  f.host.links = { get: () => [{ type: 'pr', url: 'https://github.com/example/repo/pull/42' }] };
  f.host.deliver = async () => { attempts++; throw new Error('delivery uncertain'); };
  f.live.a.status = 'closed'; f.live.a.assignee = null;
  assert.match((await restore(f))?.refuse || '', /missing or closed/);
  assert.match((await restore(f))?.refuse || '', /missing or closed/);
  assert.equal(attempts, 1);
  const receipts = Object.values(f.doc().workerLaunches[out.launch_id].closedBeadWakeNotices);
  assert.equal(receipts[0].state, 'uncertain');
});

test('closed-bead refusal without PR links does not send; another held open claim resumes without notice', async () => {
  const f = fixture(2); await dormantWorker(f); const sent = [];
  f.host.deliver = async (...args) => { sent.push(args); return { mode: 'live' }; };
  f.live.a.status = 'closed'; f.live.a.assignee = null;
  assert.match((await restore(f))?.refuse || '', /missing or closed/);
  assert.equal(sent.length, 0);
  f.host.links = { get: () => [{ type: 'pr', url: 'https://github.com/example/repo/pull/42' }] };
  f.live.b.status = 'in_progress'; f.live.b.assignee = 'aw:worker-1';
  assert.equal((await restore(f))?.refuse, undefined);
  assert.equal(sent.length, 0);
});

for (const verdict of ['changes_requested', 'approved']) for (const toolName of ['requestReviewTool', 'spawnWorkerTool']) test(`${toolName} lets the queen reopen a retained reviewer after ${verdict}, preserving receipts without spawning`, async () => {
  const tool = (await import('./helpers/tools.mjs'))[toolName];
  const { reviewFields } = await import('../server/review-state.js');
  const { cellCounts } = await import('../public/model.js');
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const { give, record, out } = await reviewRounds(f);
  await give(verdict, 'c1');
  const receipt = structuredClone(f.doc().operations[record().verdictOpId]);
  const earlier = structuredClone(record().verdict);
  const sent = [];
  f.host.deliver = async (sid, text) => {
    sent.push({ sid, text });
    if (sid === out.session_id) {
      const resumed = await workers.workerLaunchContext({ sid, task: { id: 'task' }, reason: 'message', host: f.host });
      assert.equal(resumed?.refuse, undefined);
    }
    return { mode: 'live' };
  };
  f.host.sessions.spawn = async () => { assert.fail('retained review must not spawn'); };
  const response = await tool.handler({ host: f.host, caller: 'queen' }, { bead_id: 'a', intent: 'Check the fix', commit: 'c2', reviewer_session_id: out.session_id, ...(toolName === 'spawnWorkerTool' ? { role: 'review' } : {}) });
  assert.equal(response.isError, undefined, response.content[0].text);
  const reopened = response.structuredContent;
  assert.equal(reopened.session_id, out.session_id);
  assert.equal(reopened.review_id, out.review_id);
  assert.equal(record().round, 2);
  assert.equal(attachmentsFor(f.rt, f.host, 'a').find(a => a.session_id === out.session_id).round, 2);
  assert.equal(record().state, 'in_review');
  assert.equal(record().verdict, undefined);
  assert.deepEqual(record().history[0].verdict, earlier);
  assert.deepEqual(f.doc().operations[receipt.id], receipt);
  assert(sent.some(m => m.sid === out.session_id && /c2/.test(m.text) && /Check the fix/.test(m.text)));
  const bead = f.rt.snapshots.graph.beads.a;
  assert.equal(deriveActivity(f.rt, f.host, f.doc().cells.cell, bead).state, 'in_review');
  assert.equal(reviewFields(f.rt, 'a').reviewState, 'in_review');
  const hive = { edges: [], beads: { ...f.rt.snapshots.graph.beads, a: { ...bead, ...reviewFields(f.rt, 'a') } } };
  assert.equal(cellCounts(hive, f.doc().cells.cell).in_review, 1);
  await assert.rejects(give('approved', 'c1'), /commit|earlier round/);
  assert.equal(record().state, 'in_review');
  await give('approved', 'c2');
  assert.equal(record().state, 'approved');
  assert.equal(record().history.length, 1);
  assert.equal(f.live.a.metadata.hive_evidence.length, 2);
  assert.deepEqual(f.doc().operations[receipt.id], receipt);
});

for (const verdict of ['changes_requested', 'approved']) for (const invalid of ['archived', 'other-bead', 'builder', 'same-commit', 'missing-commit', 'unsettled']) test(`retained review after ${verdict} refuses ${invalid} without opening a round`, async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const { give, record, out } = await reviewRounds(f);
  await give(verdict, 'c1');
  let sid = out.session_id;
  if (invalid === 'archived') f.board.get(sid).archived = true;
  if (invalid === 'other-bead') f.doc().bindings.cell.find(b => b.sessionId === sid).beadId = 'b';
  if (invalid === 'builder') sid = 'queen';
  if (invalid === 'unsettled') f.doc().operations[record().verdictOpId].state = 'uncertain';
  f.host.sessions.spawn = async () => { assert.fail('invalid retained review must not spawn'); };
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'Check fix', reviewer_session_id: sid, ...(invalid === 'missing-commit' ? {} : { commit: invalid === 'same-commit' ? 'c1' : 'c2' }) }), /archived|bound reviewer|worked on|new commit|requires.*commit|unsettled/i);
  assert.equal(record().state, verdict);
  assert.equal(record().history, undefined);
});

for (const state of ['failed', 'uncertain']) test(`retained review tells the queen when reviewer mail is ${state}`, async () => {
  const f = holderFixture(); await launchRecording(f);
  const out = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'Review', commit: 'c1' });
  await reviews.reviewVerdict(f.rt, f.host, f.worker(out.session_id), { bead_id: 'a', verdict: 'changes_requested', summary: 'Fix', commit: 'c1' });
  f.sent.length = 0;
  f.host.deliver = async (sid, text) => {
    if (sid === out.session_id) return { mode: 'error', error: 'Mail unavailable', ...(state === 'uncertain' ? { outcome: 'unknown' } : {}) };
    f.sent.push({ sid, text }); return { mode: 'live' };
  };
  const result = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', reviewer_session_id: out.session_id, intent: 'Review fix', commit: 'c2' });
  assert.equal(result.delivery.state, state);
  assert.equal(f.doc().reviews[out.review_id].state, 'in_review');
  const notice = f.sent.find(m => m.sid === 'queen');
  assert.ok(notice);
  assert.ok(notice.text.includes(state), notice.text);
  assert.match(notice.text, /Mail unavailable/);
});

for (const field of ['agent', 'model', 'effort', 'override_reason', 'codex_approval']) test(`retained review refuses ${field} instead of silently ignoring it`, async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const { give, record, out } = await reviewRounds(f);
  await give('changes_requested', 'c1');
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', reviewer_session_id: out.session_id, intent: 'Review fix', commit: 'c2', [field]: field === 'codex_approval' ? 'never' : 'different' }), /cannot.*reviewer_session_id/i);
  assert.equal(record().state, 'changes_requested');
  assert.equal(record().history, undefined);
});


test('exited reviewers resume with verdict authority and can be retained for another round', async () => {
  const f = fixture(1); reviewFixture(f); await dispatchFixture(f);
  const { out, give, record } = await reviewRounds(f);
  const session = f.board.get(out.session_id);
  session.status = 'exited';
  tracking.reconcileInactiveBindings(f.rt, f.host);
  session.status = 'idle';
  await give('changes_requested', 'c1');
  session.status = 'exited';
  tracking.reconcileInactiveBindings(f.rt, f.host);
  session.status = 'idle';
  const reopened = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'Check fix', commit: 'c2', reviewer_session_id: out.session_id });
  assert.equal(reopened.session_id, out.session_id);
  await give('approved', 'c2');
  assert.equal(record().state, 'approved');
  assert.equal(record().round, 2);
});

test('exited coordinators retain binding-based authority when resumed', async () => {
  const { participation } = await import('../server/access.js');
  const f = fixture();
  const sid = 'resumable-coordinator';
  const session = { sessionId: sid, status: 'exited' };
  f.board.set(sid, session);
  f.doc().bindings.cell = [{ sessionId: sid, beadId: 'a', role: 'coordinator', active: true }];
  tracking.reconcileInactiveBindings(f.rt, f.host);
  session.status = 'idle';
  assert.equal(participation(f.rt, f.host, sid)[0]?.role, 'coordinator');
});

function refreshFixture(t) {
  const f = fixture(8);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-refresh-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  f.rt.paths = { root };
  reviewFixture(f);
  f.live.stream = raw('stream', 'root', { metadata: { hive_kind: 'workstream' } });
  f.live.a.dependencies[0].depends_on_id = 'stream';
  f.live.b.dependencies[0].depends_on_id = 'stream';
  f.rt.beads.close = async id => { f.live[id].status = 'closed'; };
  return f;
}

test('closing work prompts its workstream until summary or next action is refreshed', async t => {
  for (const field of ['summary', 'next_action']) {
    const f = refreshFixture(t);
    await f.rt.snapshots.refresh();
    const out = await finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'Released' });
    assert.equal(out.workstream_refresh.bead_id, 'stream');
    assert.match(out.workstream_refresh.action, /summary.*next_action/);
    let context = await buildContext(f.rt, f.host, f.actor());
    assert.deepEqual(context.attention.workstreams_needing_refresh.map(b => b.bead_id), ['stream']);
    await updateBead(f.rt, f.actor(), { bead_id: 'stream', title: 'Workstream' });
    assert.equal((await buildContext(f.rt, f.host, f.actor())).attention.workstreams_needing_refresh.length, 1);
    await updateBead(f.rt, f.actor(), { bead_id: 'stream', [field]: 'Current plan' });
    context = await buildContext(f.rt, f.host, f.actor());
    assert.deepEqual(context.attention.workstreams_needing_refresh, []);
    await finishBead(f.rt, f.actor(), { bead_id: 'b', outcome: 'dropped', summary: 'No longer needed' });
    assert.equal((await buildContext(f.rt, f.host, f.actor())).attention.workstreams_needing_refresh.length, 1);
    assert.deepEqual((await buildContext(f.rt, f.host, f.actor('queen2', 'other'))).attention.workstreams_needing_refresh, []);
  }
});

test('failed closes do not prompt and failed refreshes do not clear the prompt', async t => {
  const f = refreshFixture(t);
  await f.rt.snapshots.refresh();
  const close = f.rt.beads.close;
  f.rt.beads.close = async () => { throw new Error('refused'); };
  await assert.rejects(finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'Finished' }));
  assert.deepEqual((await buildContext(f.rt, f.host, f.actor())).attention.workstreams_needing_refresh, []);
  f.rt.beads.close = close;
  await finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'Finished' });
  f.rt.beads.update = async () => { throw new Error('refused'); };
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'stream', summary: 'Current' }));
  assert.equal((await buildContext(f.rt, f.host, f.actor())).attention.workstreams_needing_refresh.length, 1);
});

test('a close during a workstream refresh remains pending', async t => {
  const f = refreshFixture(t);
  await f.rt.snapshots.refresh();
  await finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'Finished' });
  const update = f.rt.beads.update;
  f.rt.beads.update = async (id, patch, ...args) => {
    if (id === 'stream') await finishBead(f.rt, f.actor(), { bead_id: 'b', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'Also finished' });
    return update(id, patch, ...args);
  };
  await updateBead(f.rt, f.actor(), { bead_id: 'stream', summary: 'New summary' });
  const out = await buildContext(f.rt, f.host, f.actor());
  assert.equal(out.attention.workstreams_needing_refresh[0].closed_bead_id, 'b');
});

test('closing nested work and then its workstream prompts the nearest open workstream', async t => {
  const f = refreshFixture(t);
  f.live.inner = raw('inner', 'stream', { metadata: { hive_kind: 'workstream' } });
  f.live.a.dependencies[0].depends_on_id = 'inner';
  f.live.b.dependencies[0].depends_on_id = 'inner';
  f.rt.beads.finishFenced = async (id, patch, who, check, applied) => {
    check({ issues: Object.values(f.live), errors: [] });
    f.live[id].status = 'closed';
    applied();
  };
  await f.rt.snapshots.refresh();
  const first = await finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'Finished' });
  assert.equal(first.workstream_refresh.bead_id, 'inner');
  await f.rt.snapshots.refresh();
  await finishBead(f.rt, f.actor(), { bead_id: 'b', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'Finished' });
  await f.rt.snapshots.refresh();
  const group = await finishBead(f.rt, f.actor(), { bead_id: 'inner', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'Released group' });
  assert.equal(group.workstream_refresh.bead_id, 'stream');
  const out = await buildContext(f.rt, f.host, f.actor());
  assert.deepEqual(out.attention.workstreams_needing_refresh.map(b => b.bead_id), ['stream']);
});

test('a closed workstream still prompts when writing its outcome fails', async t => {
  const f = refreshFixture(t);
  f.live.a.status = 'closed';
  f.live.b.status = 'closed';
  f.rt.beads.finishFenced = async (id, patch, who, check, written) => {
    check({ issues: Object.values(f.live), errors: [] });
    written(0);
    f.live[id].status = 'closed';
    written(1);
    throw Object.assign(new Error('Outcome refused'), { step: 2 });
  };
  f.live.outer = raw('outer', 'root', { metadata: { hive_kind: 'workstream' } });
  f.live.stream.dependencies[0].depends_on_id = 'outer';
  await f.rt.snapshots.refresh();
  await assert.rejects(finishBead(f.rt, f.actor(), { bead_id: 'stream', outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'Released' }));
  const out = await buildContext(f.rt, f.host, f.actor());
  assert.deepEqual(out.attention.workstreams_needing_refresh.map(b => b.bead_id), ['outer']);
});

test('review launch records a stale-pin fallback and preserves the pinned settings', async () => {
  const f = holderFixture('claude'); await launchRecording(f);
  const pinned = { mode: 'pinned', agent: 'codex', model: 'removed-model', effort: 'medium' };
  f.rt.metadata.mutate(d => { d.cells.cell.reviewPolicy = { secondary: pinned }; });
  const out = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review' });
  assert.equal(f.launched[0].agent, 'codex');
  assert.equal(f.launched[0].model, 'gpt-6.1-sol');
  assert.equal(f.doc().reviews[out.review_id].policy.fallback.pinned.model, 'removed-model');
  assert.deepEqual(f.doc().cells.cell.reviewPolicy.secondary, pinned);
  assert.ok(f.sent.some(m => /Automatic host defaults/.test(m.text)));
});

for (const failure of ['throws', 'missing', 'invalid']) test(`review launch preserves the pin and records a ${failure} catalogue read`, async () => {
  const f = holderFixture('claude'); await launchRecording(f);
  if (failure === 'throws') f.host.agents.list = async () => { throw new Error('offline'); };
  if (failure === 'missing') delete f.host.agents;
  if (failure === 'invalid') f.host.agents.list = async () => null;
  const out = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review' });
  assert.equal(f.launched[0].agent, 'codex');
  assert.equal(f.launched[0].model, 'gpt-6.1-sol');
  assert.equal(f.launched[0].effort, 'medium');
  assert.match(out.policy.catalogUnavailable, /installed agents list/);
  assert.equal(out.policy.fallback, undefined);
  assert.equal(f.doc().reviews[out.review_id].policy.catalogUnavailable, out.policy.catalogUnavailable);
  assert.ok(f.sent.some(m => /catalogue unavailable/.test(m.text)));
});

test('full coordinator override can launch while no pinned reviewer is installed', async () => {
  const f = holderFixture('codex'); await launchRecording(f);
  f.host.agents.list = async () => [];
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review', agent: 'claude', model: 'sonnet', effort: 'high', override_reason: 'Explicit alternate configuration' });
  assert.equal(f.launched[0].model, 'sonnet');
  assert.equal(out.policy.overrideReason, 'Explicit alternate configuration');
  assert.equal(out.policy.fallback, undefined);
});

test('automatic review resolves the current host front at launch and persists its selection', async () => {
  const f = holderFixture('codex'); await launchRecording(f);
  let reads = 0;
  f.host.version = '1.94.0';
  f.host.agents.front = async options => {
    assert.deepEqual(options.agents, ['claude']);
    assert.ok(Array.isArray(options.excludeModels));
    reads++;
    return { read: '2026-11-01', front: [{ agent: 'claude', model: 'opus', effort: 'high', usd: 2, quality: 80, minutes: 4 }] };
  };
  const out = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review' });
  assert.equal(reads, 1);
  assert.equal(f.launched[0].agent, 'claude');
  assert.equal(f.launched[0].effort, 'high');
  assert.equal(f.doc().reviews[out.review_id].policy.selection.pick.quality, 80);
  assert.equal(out.policy.sameProvider, false);
});

test('Automatic launch fallback records and notifies the queen that the tier is not guaranteed', async () => {
  const f = holderFixture('claude'); await launchRecording(f);
  f.host.agents.front = async () => ({ front: [] });
  const out = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review' });
  assert.match(out.policy.selection.warning, /tier is not guaranteed/);
  assert.ok(f.sent.some(m => m.sid === 'queen' && /WARNING:.*tier is not guaranteed/.test(m.text)));
});

const mergeHead = 'a'.repeat(40);
const hiveMerge = (extra = {}) => ({ kind: 'merge', label: 'PR merged', url: 'https://github.com/psjamesh/agent-wrangler-hive/pull/123', merged_head: mergeHead, ...extra });
function mergeFixture() {
  const f = fixture(); reviewFixture(f);
  f.doc().reviews.approval = { cellId: 'cell', workBeadId: 'a', state: 'approved', commit: mergeHead, verdict: { value: 'approved' }, updatedAt: 1 };
  f.rt.beads.close = async id => { f.live[id].status = 'closed'; };
  return f;
}

for (const action of ['update', 'finish']) {
  const record = (f, evidence) => action === 'update'
    ? updateBead(f.rt, f.actor(), { bead_id: 'a', add_evidence: [evidence] })
    : finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', summary: 'Delivered', evidence: [evidence] });
  test(`${action} preserves exact approved head in Hive merge evidence`, async () => {
    const f = mergeFixture();
    await record(f, hiveMerge());
    assert.equal(f.live.a.metadata.hive_evidence[0].merged_head, mergeHead);
  });
  for (const commit of [mergeHead.slice(0, 7), mergeHead.slice(0, 12).toUpperCase(), mergeHead.toUpperCase()]) {
    test(`${action} accepts matching approved SHA ${commit}`, async () => {
      const f = mergeFixture();
      f.doc().reviews.approval.commit = commit;
      await record(f, hiveMerge());
      assert.equal(f.live.a.metadata.hive_evidence[0].merged_head, mergeHead);
    });
  }
  for (const commit of ['aaaaaa', 'baaaaaa', 'a'.repeat(41), 'aaaaaag', '', null]) {
    test(`${action} refuses invalid or mismatched approved SHA ${commit}`, async () => {
      const f = mergeFixture();
      f.doc().reviews.approval.commit = commit;
      await assert.rejects(record(f, hiveMerge()), /merge.*(head|review)/i);
      assert.equal(f.live.a.metadata.hive_evidence, undefined);
      assert.notEqual(f.live.a.status, 'closed');
    });
  }
  for (const scenario of ['missing head', 'different head', 'no review', 'other bead', 'changes requested', 'newer review', 'missing URL']) {
    test(`${action} refuses Hive merge evidence with ${scenario} before writing`, async () => {
      const f = mergeFixture();
      const evidence = hiveMerge();
      if (scenario === 'missing head') delete evidence.merged_head;
      if (scenario === 'different head') evidence.merged_head = 'b'.repeat(40);
      if (scenario === 'no review') delete f.doc().reviews.approval;
      if (scenario === 'other bead') f.doc().reviews.approval.workBeadId = 'b';
      if (scenario === 'changes requested') f.doc().reviews.approval.state = 'changes_requested';
      if (scenario === 'newer review') f.doc().reviews.newer = { cellId: 'cell', workBeadId: 'a', state: 'cancelled', updatedAt: 2 };
      if (scenario === 'missing URL') delete evidence.url;
      await assert.rejects(record(f, evidence), /merge.*(head|review|URL)/i);
      assert.equal(f.live.a.metadata.hive_evidence, undefined);
      assert.notEqual(f.live.a.status, 'closed');
    });
  }
}

for (const action of ['update', 'finish']) {
  for (const extra of [
    { url: 'https://github.com/psjamesh/agent-wrangler-hive/pull/123/files' },
    { url: 'https://github.com/psjamesh/agent-wrangler-hive/pull/123/commits' },
    { url: 'https://github.com/psjamesh/agent-wrangler-hive/pull/123/checks' },
    { url: 'https://www.github.com/psjamesh/agent-wrangler-hive/pull/123' },
    { kind: 'Merge' },
    { kind: 'MERGED' },
  ]) {
    test(`${action} rejects mismatched Hive merge evidence with variant ${JSON.stringify(extra)}`, async () => {
      const f = mergeFixture();
      const evidence = hiveMerge({ merged_head: 'b'.repeat(40), ...extra });
      const input = { bead_id: 'a', outcome: 'done', summary: 'Delivered' };
      await assert.rejects(action === 'update'
        ? updateBead(f.rt, f.actor(), { ...input, add_evidence: [evidence] })
        : finishBead(f.rt, f.actor(), { ...input, evidence: [evidence] }), /merge.*(head|review)/i);
      assert.equal(f.live.a.metadata.hive_evidence, undefined);
      assert.notEqual(f.live.a.status, 'closed');
    });
  }
}

test('merge evidence kinds are stored in lowercase for pickup handoff detection', async () => {
  const f = mergeFixture();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', add_evidence: [hiveMerge({ kind: 'Merge' })] });
  assert.equal(f.live.a.metadata.hive_evidence[0].kind, 'merge');
});

for (const action of ['update', 'finish']) test(`${action} merge evidence references the human answer's original pinned PR head without a new gate`, async () => {
  const f = mergeFixture();
  const url = 'https://github.com/example/agent-wrangler/pull/123';
  f.rt.metadata.mutate(d => { d.requests = {
    hreq_pin: { id: 'hreq_pin', cellId: 'cell', beadId: 'a', kind: 'approval', state: 'answered', subjectPin: { kind: 'pr', url, revision: mergeHead }, answer: { author: 'human', at: 10, subjectPin: { kind: 'pr', url, revision: mergeHead } }, subjectObservation: { revision: 'b'.repeat(40) } },
  }; });
  const evidence = [{ kind: 'merge', label: 'Core PR merged', url, merged_head: 'b'.repeat(40) }];
  if (action === 'update') await updateBead(f.rt, f.actor(), { bead_id: 'a', add_evidence: evidence });
  else await finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', summary: 'Delivered', evidence });
  const saved = f.live.a.metadata.hive_evidence.at(-1);
  assert.equal(saved.merged_head, 'b'.repeat(40));
  assert.deepEqual(saved.human_answer, { request_id: 'hreq_pin', at: 10, subject_pin: { kind: 'pr', url, revision: mergeHead }, matches_merged_head: false });
});

for (const extra of [{ cellId: 'other' }, { beadId: 'b' }, { answer: { author: 'queen' } }]) test(`merge subject provenance excludes unrelated or queen answers ${JSON.stringify(extra)}`, async () => {
  const f = mergeFixture(), url = 'https://github.com/example/agent-wrangler/pull/123';
  f.rt.metadata.mutate(d => { d.requests = { hreq_pin: { id: 'hreq_pin', cellId: 'cell', beadId: 'a', kind: 'approval', answer: { author: 'human', at: 10, subjectPin: { kind: 'pr', url, revision: mergeHead } }, ...extra } }; });
  await updateBead(f.rt, f.actor(), { bead_id: 'a', add_evidence: [{ kind: 'merge', label: 'Core PR merged', url, merged_head: mergeHead }] });
  assert.equal(f.live.a.metadata.hive_evidence.at(-1).human_answer, undefined);
});

test('merge subject provenance explicitly marks a matching merged head', async () => {
  const f = mergeFixture(), url = 'https://github.com/example/agent-wrangler/pull/123';
  f.rt.metadata.mutate(d => { d.requests = { hreq_pin: { id: 'hreq_pin', cellId: 'cell', beadId: 'a', kind: 'approval', answer: { author: 'human', at: 10, subjectPin: { kind: 'pr', url, revision: mergeHead } } } }; });
  await updateBead(f.rt, f.actor(), { bead_id: 'a', add_evidence: [{ kind: 'merge', label: 'Core PR merged', url, merged_head: mergeHead }] });
  assert.equal(f.live.a.metadata.hive_evidence.at(-1).human_answer.matches_merged_head, true);
});

for (const outcome of ['dropped', 'superseded', 'duplicate']) {
  test(`completion evidence guard leaves ${outcome} unaffected`, async () => {
    const f = mergeFixture();
    await finishBead(f.rt, f.actor(), { bead_id: 'a', outcome, summary: 'Stopped' });
    assert.equal(f.live.a.status, 'closed');
  });
}

test('done refuses missing evidence without changing the bead', async () => {
  const f = mergeFixture();
  await assert.rejects(finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', summary: 'Delivered' }), /no evidence/);
  assert.equal(f.live.a.status, 'open');
  assert.equal(f.live.a.metadata.hive_evidence, undefined);
});

const proofPr = 'https://github.com/example/project/pull/12';
for (const state of ['OPEN', undefined, 'MERGED', 'CLOSED']) {
  test(`done checks PR evidence against observed state ${state}`, async () => {
    const f = mergeFixture();
    f.doc().prLabels = { [proofPr]: { state } };
    f.live.a.metadata.hive_evidence = [{ kind: 'pr', label: 'Implementation', url: proofPr }];
    const finish = () => finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', summary: 'Delivered' });
    if (['MERGED', 'CLOSED'].includes(state)) await finish();
    else {
      await assert.rejects(finish(), /PR\(s\).*example\/project\/pull\/12/);
      assert.equal(f.live.a.status, 'open');
    }
  });
}

test('done accepts submitted merge evidence for a stored PR and non-PR evidence', async () => {
  for (const evidence of [
    [{ kind: 'merge', label: 'Merged', url: proofPr }],
    [{ kind: 'test', label: 'Verified outcome' }],
  ]) {
    const f = mergeFixture();
    if (evidence[0].kind === 'merge') f.live.a.metadata.hive_evidence = [{ kind: 'pr', label: 'Implementation', url: `${proofPr}/files` }];
    await finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', summary: 'Delivered', evidence });
    assert.equal(f.live.a.status, 'closed');
  }
});

for (const role of ['queen', 'coordinator', 'worker']) {
  test(`completion evidence override is explicit, recorded and restricted: ${role}`, async () => {
    const f = mergeFixture();
    const actor = f.actor();
    actor.role = role;
    actor.cells[0].role = role;
    if (role === 'coordinator') f.doc().bindings.cell = [{ sessionId: 'queen', beadId: 'a', role: 'coordinator', active: true }];
    if (role === 'worker') {
      f.doc().cells.cell.queenSessionId = 'another-queen';
      f.doc().bindings.cell = [{ sessionId: 'queen', beadId: 'a', role: 'worker', active: true }];
    }
    const input = { bead_id: 'a', outcome: 'done', summary: 'Delivered', override_reason: 'Acceptance verified externally; PR is follow-up work.' };
    if (role === 'worker') {
      await assert.rejects(finishBead(f.rt, actor, input), /queen|coordinator/);
      assert.equal(f.live.a.metadata.hive_evidence, undefined);
    } else {
      await finishBead(f.rt, actor, input);
      const proof = f.live.a.metadata.hive_evidence.find(e => e.kind === 'completion-override');
      assert.equal(proof.detail, input.override_reason);
      assert.equal(proof.by, 'aw:queen');
    }
  });
}

test('completion guard checks every PR and accepts core terminal observations', async () => {
  const f = mergeFixture();
  const second = 'https://github.com/example/project/pull/13';
  const evidence = [{ label: 'First PR', url: proofPr }, { label: 'Second PR', url: second }, { kind: 'merge', label: 'First merged', url: proofPr }];
  await assert.rejects(finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', summary: 'Delivered', evidence }), /pull\/13/);
  f.host.links = { prObservation: url => url === second ? { state: 'closed' } : null };
  await finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'done', summary: 'Delivered', evidence });
  assert.equal(f.live.a.status, 'closed');
});

test('coordinator override can retire an unresolved PR but blank reasons cannot', async () => {
  const f = mergeFixture();
  f.live.a.metadata.hive_evidence = [{ label: 'PR', url: proofPr }];
  const input = { bead_id: 'a', outcome: 'done', summary: 'Delivered' };
  await assert.rejects(finishBead(f.rt, f.actor(), { ...input, override_reason: '  ' }), /cannot be empty/);
  await finishBead(f.rt, f.actor(), { ...input, override_reason: 'Verified acceptance separately; remaining PR is optional.' });
  assert.equal(f.live.a.metadata.hive_evidence.at(-1).kind, 'completion-override');
});

test('group completion also checks evidence before its fenced writes', async () => {
  const f = mergeFixture();
  f.live.b.dependencies[0].depends_on_id = 'a';
  f.live.b.status = 'closed';
  f.rt.beads.finishFenced = async (id, patch, who, check) => {
    check({ issues: Object.values(f.live), errors: [] });
    f.live[id].status = 'closed';
    f.live[id].metadata.hive_evidence = patch.evidence;
  };
  await f.rt.snapshots.refresh();
  const input = { bead_id: 'a', outcome: 'done', summary: 'Delivered' };
  await assert.rejects(finishBead(f.rt, f.actor(), input), /no evidence/);
  assert.equal(f.live.a.status, 'open');
  await finishBead(f.rt, f.actor(), { ...input, override_reason: 'All child acceptance verified.' });
  assert.equal(f.live.a.metadata.hive_evidence.at(-1).detail, 'All child acceptance verified.');
});


test('a queen can close a cluster anyway on the human\'s reason, child by child, with existing tools', async () => {
  const f = fixture(); reviewFixture(f);
  f.rt.beads.close = async id => { f.live[id].status = 'closed'; };
  f.rt.beads.release = async (id, who, { status }) => { f.live[id].assignee = null; f.live[id].status = status; };
  f.rt.beads.finishFenced = async (id, patch, who, check) => {
    check({ issues: Object.values(f.live), errors: [] });
    f.live[id].status = 'closed';
    f.live[id].metadata.hive_evidence = patch.evidence;
  };
  f.live.a.assignee = actorFor('worker-1');
  f.live.a.status = 'in_progress';
  f.live.a.metadata.hive_evidence = [{ kind: 'pr', label: 'Unmerged attempt', url: 'https://github.com/example/project/pull/7' }];
  await f.rt.snapshots.refresh();
  const reason = { kind: 'decision', label: 'Human chose to close anyway', detail: 'No longer needed after the redesign.' };
  await assert.rejects(finishBead(f.rt, f.actor(), { bead_id: 'ws', outcome: 'dropped', summary: 'Closed anyway', evidence: [reason] }), /not finished yet/);
  await assert.rejects(finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'dropped', summary: 'Closed anyway', evidence: [reason] }), /claimed by/);
  await releaseBead(f.rt, f.actor(), { bead_id: 'a', force: true, reason: 'Human chose to close the cluster anyway.', status: 'open' });
  await finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'dropped', summary: 'Closed anyway', evidence: [reason] });
  await assert.rejects(finishBead(f.rt, f.actor(), { bead_id: 'b', outcome: 'done', summary: 'Closed anyway' }), /no evidence/);
  await finishBead(f.rt, f.actor(), { bead_id: 'b', outcome: 'done', summary: 'Closed anyway', override_reason: reason.detail });
  await f.rt.snapshots.refresh();
  await finishBead(f.rt, f.actor(), { bead_id: 'ws', outcome: 'dropped', summary: 'Closed anyway', evidence: [reason] });
  assert.deepEqual(['a', 'b', 'ws'].map(id => f.live[id].status), ['closed', 'closed', 'closed']);
  assert.equal(f.live.ws.metadata.hive_evidence.at(-1).detail, reason.detail);
  assert.equal(f.live.b.metadata.hive_evidence.at(-1).kind, 'completion-override');
});

for (const version of ['1.95.0', '2.0.0', '2.2.0', '3.0.0']) for (const holder of ['aw:worker-1', null]) test(`manual archived restore reclaims and rebinds available work (${version}, ${holder})`, async () => {
  const f = fixture(2);
  f.host.version = version;
  const launch = await dormantWorker(f);
  f.board.get('worker-1').archived = true;
  f.live.a.assignee = holder;
  f.rt.metadata.mutate(d => {
    d.workerLaunches[launch.launch_id].state = 'archived';
    d.bindings.cell.forEach(b => { b.active = false; });
  });
  const { createManifest } = await import('../server/manifest.js');
  const manifest = createManifest({ dir: '.' });
  assert.equal(manifest.engines.wranglerApi, '^2.6.0');
  const result = await manifest.hooks['session.launchContext']({ sid: 'worker-1', task: { id: 'task' }, reason: 'restore', host: f.host });
  assert.equal(result?.refuse, undefined);
  assert.equal(f.live.a.assignee, 'aw:worker-1');
  assert.equal(f.doc().workerLaunches[launch.launch_id].state, 'launched');
  assert(f.doc().bindings.cell.some(b => b.sessionId === 'worker-1' && b.beadId === 'a' && b.active));
});

for (const version of ['1.95.0', '2.2.0']) for (const change of ['owner', 'closed', 'capacity', 'retained-capacity', 'disabled', 'task']) test(`manual archived restore revalidates ${change} (${version})`, async () => {
  const f = fixture(1);
  f.host.version = version;
  await dormantWorker(f);
  f.board.get('worker-1').archived = true;
  if (change !== 'retained-capacity') f.live.a.assignee = null;
  if (change === 'owner') f.live.a.assignee = 'aw:replacement';
  if (change === 'closed') f.live.a.status = 'closed';
  if (change.endsWith('capacity')) { f.live.b.assignee = 'aw:queen'; f.live.b.status = 'in_progress'; }
  if (change === 'disabled') f.rt.metadata.mutate(d => { d.cells.cell.enabled = false; });
  const result = await workers.workerLaunchContext({ sid: 'worker-1', task: { id: change === 'task' ? 'other-task' : 'task' }, reason: 'restore', host: f.host });
  assert.match(result?.refuse || '', { owner: /already claimed/, closed: /missing or closed/, capacity: /limit/, 'retained-capacity': /limit/, disabled: /turned off/, task: /different task/ }[change]);
  assert.notEqual(f.doc().workerLaunches[Object.keys(f.doc().workerLaunches)[0]].state, 'binding');
});


for (const version of ['1.94.0', undefined, '1.95.0-beta.1']) for (const reason of ['resume', 'restore']) test(`archived restore fails safely on unsupported API ${version} (${reason})`, async () => {
  const f = fixture(2);
  f.host.version = version;
  await dormantWorker(f);
  f.board.get('worker-1').archived = true;
  const before = structuredClone(f.doc());
  const result = await workers.workerLaunchContext({ sid: 'worker-1', task: { id: 'task' }, reason, host: f.host });
  assert.match(result?.refuse || '', /requires Agent Wrangler host API >=1\.95\.0/);
  assert.deepEqual(f.doc(), before);
});


test('manual restore reserves capacity and protects its claim until core confirms resume', async () => {
  const f = fixture(1);
  f.host.version = '1.95.0';
  const launch = await dormantWorker(f);
  f.board.get('worker-1').archived = true;
  const result = await workers.workerLaunchContext({ sid: 'worker-1', task: { id: 'task' }, reason: 'restore', host: f.host });
  assert.equal(result?.refuse, undefined);
  assert.equal(capacity(f.rt).used, 1);
  await archival.releaseArchivedClaims(f.rt, f.host);
  assert.equal(f.live.a.assignee, 'aw:worker-1');
  assert.equal(f.doc().workerLaunches[launch.launch_id].state, 'launched');
  await assert.rejects(claimBead(f.rt, f.actor(), { bead_id: 'b' }), /limit/);
  f.board.get('worker-1').archived = false;
  const { createManifest } = await import('../server/manifest.js');
  createManifest({ dir: '.' }).session.onResume({ sessionId: 'worker-1', reason: 'restore', host: f.host });
  assert.equal(f.rt.workerRestores.size, 0);
  assert.equal(capacity(f.rt).used, 1);
});

test('failed core restore reservations expire without leaving capacity stuck', async () => {
  const f = fixture(1);
  f.host.version = '1.95.0';
  await dormantWorker(f);
  f.board.get('worker-1').archived = true;
  assert.equal((await workers.workerLaunchContext({ sid: 'worker-1', task: { id: 'task' }, reason: 'restore', host: f.host }))?.refuse, undefined);
  f.rt.workerRestores.get('worker-1').at -= 10 * 60 * 1000;
  assert.equal(capacity(f.rt).used, 0);
  assert.equal(f.rt.workerRestores.size, 0);
});

test('a refused scheduled resume preserves an in-flight manual restore reservation', async () => {
  const f = fixture(1);
  f.host.version = '1.95.0';
  const launch = await dormantWorker(f);
  f.board.get('worker-1').archived = true;
  const context = { sid: 'worker-1', task: { id: 'task' }, host: f.host };
  assert.equal((await workers.workerLaunchContext({ ...context, reason: 'restore' }))?.refuse, undefined);
  const reservation = f.rt.workerRestores.get('worker-1');
  assert.ok(reservation);
  const binding = structuredClone(f.doc().bindings.cell);
  assert.match((await workers.workerLaunchContext({ ...context, reason: 'resume' }))?.refuse || '', /scheduled resumes remain refused/);
  assert.equal(f.rt.workerRestores.get('worker-1'), reservation);
  assert.equal(capacity(f.rt).used, 1);
  await archival.releaseArchivedClaims(f.rt, f.host);
  assert.equal(f.live.a.assignee, 'aw:worker-1');
  assert.equal(f.doc().workerLaunches[launch.launch_id].state, 'launched');
  assert.deepEqual(f.doc().bindings.cell, binding);
  f.board.get('worker-1').archived = false;
  const { createManifest } = await import('../server/manifest.js');
  createManifest({ dir: '.' }).session.onResume({ sessionId: 'worker-1', reason: 'restore', host: f.host });
  assert.equal(f.rt.workerRestores.size, 0);
  assert.equal(capacity(f.rt).used, 1);
});

async function hierarchyFixture(f) {
  const { createSnapshotCache } = await import('../server/snapshots.js');
  const listeners = new Set();
  f.rt.beads.hierarchy = { generation: 0, writing: false };
  f.rt.beads.onHierarchySettled = fn => { listeners.add(fn); return () => listeners.delete(fn); };
  f.rt.snapshots = createSnapshotCache({ beads: f.rt.beads });
  await f.rt.snapshots.refresh();
  return {
    start() { f.rt.beads.hierarchy.writing = true; f.rt.beads.hierarchy.generation++; },
    settle() {
      f.rt.beads.hierarchy.writing = false;
      f.rt.beads.hierarchy.generation++;
      for (const fn of listeners) fn();
    },
  };
}

test('worker launch repeats an all-issues export that overlaps a hierarchy write', async () => {
  const f = fixture();
  await dispatchFixture(f);
  const hierarchy = await hierarchyFixture(f);
  const load = f.rt.beads.loadSnapshot;
  let allReads = 0;
  f.rt.beads.loadSnapshot = async options => {
    const graph = await load(options);
    if (options?.all && ++allReads === 1) {
      hierarchy.start();
      setImmediate(() => hierarchy.settle());
    }
    return graph;
  };
  const out = await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build it' });
  assert.equal(out.session_id, 'worker-1');
  assert.ok(allReads >= 2);
  assert.equal(Object.values(f.doc().workerLaunches).some(l => l.state === 'uncertain'), false);
});

for (const review of [false, true]) test(`${review ? 'reviewer' : 'worker'} startup waits out hierarchy settlement without an uncertain reservation`, async () => {
  const f = fixture();
  if (review) reviewFixture(f);
  await dispatchFixture(f);
  const hierarchy = await hierarchyFixture(f);
  const spawn = f.host.sessions.spawn;
  f.host.sessions.spawn = async options => {
    hierarchy.start();
    setImmediate(() => hierarchy.settle());
    return spawn(options);
  };
  const input = { bead_id: 'a', intent: 'do the work' };
  const out = review ? await reviews.requestReview(f.rt, f.host, f.actor(), input)
    : await workers.spawnWorker(f.rt, f.host, f.actor(), input);
  assert.equal(out.session_id, 'worker-1');
  assert.equal(f.doc().workerLaunches[out.launch_id].state, 'launched');
  if (review) assert.equal(f.doc().reviews[out.review_id].state, 'in_review');
});

test('a hierarchy change during launch admission cannot grant access to a moved bead', async () => {
  const f = fixture();
  await dispatchFixture(f);
  const hierarchy = await hierarchyFixture(f);
  const load = f.rt.beads.loadSnapshot;
  let moved = false;
  f.rt.beads.loadSnapshot = async options => {
    const graph = await load(options);
    if (options?.all && !moved) {
      moved = true;
      hierarchy.start();
      f.live.a.dependencies = [{ issue_id: 'a', depends_on_id: 'other-root', type: 'parent-child' }];
      setImmediate(() => hierarchy.settle());
    }
    return graph;
  };
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' }), /do not take part|another cell|this cell/i);
  assert.deepEqual(f.doc().workerLaunches, {});
  assert.equal(f.live.a.assignee, null);
});

test('a reviewer startup export timeout leaves a cancelled review and a refused launch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); reviewFixture(f);
  let reached;
  const reading = new Promise(resolve => { reached = resolve; });
  f.host.sessions.spawn = async options => {
    workers.workerBeforeDispatch({ sessionId: 'reviewer', ext: options.ext.hive, host: f.host });
    f.rt.beads.loadSnapshot = (opts) => { reached(); return new Promise((resolve, reject) => opts?.signal?.addEventListener('abort', () => reject(new Error('cancelled')))); };
    const result = await workers.workerLaunchContext({ sid: 'reviewer', task: { id: 'task' }, reason: 'spawn', host: f.host });
    throw new Error(result.refuse);
  };
  const result = reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' }).catch(error => error);
  await reading;
  t.mock.timers.tick(10000);
  assert.match((await result).message, /safe to try again/);
  assert.equal(Object.values(f.doc().workerLaunches)[0].state, 'refused');
  assert.equal(Object.values(f.doc().reviews)[0].state, 'cancelled');
  assert.equal(f.live.a.assignee, null);
  assert.equal(capacity(f.rt).used, 0);
});

test('waiting for hierarchy settlement revalidates a caller whose queen role was removed', async () => {
  const f = fixture();
  const hierarchy = await hierarchyFixture(f);
  hierarchy.start();
  setImmediate(() => {
    f.doc().cells.cell.queenSessionId = 'replacement';
    hierarchy.settle();
  });
  await assert.rejects(createBeads(f.rt, f.actor(), { beads: [{ title: 'work', hold: false }] }), /Only the queen/);
  assert.deepEqual(f.doc().operations, {});
});

test('a reviewer admission timeout before reservation leaves a cancelled retryable review', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); reviewFixture(f);
  let reached;
  const reading = new Promise(resolve => { reached = resolve; });
  const load = f.rt.beads.loadSnapshot;
  f.rt.beads.loadSnapshot = (opts) => {
    if (opts?.signal && Object.keys(f.doc().reviews).length) { reached(); return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(new Error('cancelled')))); }
    return load(opts);
  };
  const result = reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' }).catch(error => error);
  await reading;
  t.mock.timers.tick(10000);
  assert.match((await result).message, /safe to retry/);
  assert.deepEqual(f.doc().workerLaunches, {});
  assert.equal(Object.values(f.doc().reviews)[0].state, 'cancelled');
  assert.equal(capacity(f.rt).used, 0);
});

for (const target of ['queen', 'coordinator', 'other', 'builder']) test(`helper binding cannot demote ${target}`, async () => {
  const f = holderFixture('codex', 0);
  f.board.set('coordinator', { sessionId: 'coordinator', taskId: 'task', status: 'working' });
  await bindSession(f.rt, f.host, f.actor(), { session_id: 'coordinator', role: 'coordinator' });
  await claimBead(f.rt, f.worker('other'), { bead_id: 'b' });
  await assert.rejects(bindSession(f.rt, f.host, f.worker('builder'), { bead_id: 'a', session_id: target, role: 'helper' }), /holder|queen|coordinator|helper/i);
});

for (const target of ['queen', 'other', 'legacy']) test(`legacy helper metadata preserves ${target} authority`, async () => {
  const f = holderFixture('codex', 0); await launchRecording(f);
  if (target === 'other') await claimBead(f.rt, f.worker('other'), { bead_id: 'b' });
  if (target === 'legacy') f.board.set(target, { sessionId: target, taskId: 'task', status: 'working' });
  f.rt.metadata.mutate(d => { (d.bindings.cell ||= []).push({ sessionId: target, beadId: 'a', role: 'investigator', active: true, autoEnrolled: true }); });
  if (target === 'queen') await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'b', intent: 'Build' });
  else if (target === 'other') await reviews.requestReview(f.rt, f.host, f.worker(target), { bead_id: 'b', intent: 'Review' });
  else await claimBead(f.rt, f.worker(target), { bead_id: 'b' });
});

test('a helper requires a live holder and retains the bead slot after release', async () => {
  const f = holderFixture('codex', 1); await launchRecording(f);
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'b', intent: 'Help' }, { role: 'investigator' }), /live claim holder/i);
  f.board.get('builder').archived = true;
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'Help' }, { role: 'investigator' }), /live claim holder/i);
  f.board.get('builder').archived = false;
  const helper = await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'Help' }, { role: 'investigator' });
  f.live.a.assignee = null; f.live.a.status = 'open';
  await f.rt.snapshots.refresh();
  assert.equal(capacity(f.rt).used, 1);
  await assert.rejects(claimBead(f.rt, f.worker('other'), { bead_id: 'b' }), /limit/i);
  f.board.get(helper.session_id).status = 'exited';
  assert.equal(capacity(f.rt).used, 0);
});

test('a launched helper cannot be nominated to review another bead', async () => {
  const f = holderFixture('codex', 0); await launchRecording(f);
  const helper = await workers.spawnWorker(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'Help' }, { role: 'investigator' });
  await assert.rejects(bindSession(f.rt, f.host, f.actor(), { bead_id: 'b', session_id: helper.session_id, role: 'review' }), /helper/i);
});

test('helper startup rechecks the live holder after dispatch', async () => {
  const f = holderFixture('codex', 0); await launchRecording(f);
  const spawn = f.host.sessions.spawn;
  f.host.sessions.spawn = opts => {
    f.live.a.assignee = null; f.live.a.status = 'open';
    return spawn(opts);
  };
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'Help' }, { role: 'investigator' }), /live claim holder/i);
  assert.equal(f.live.a.assignee, null);
});

for (const phase of ['export', 'applied']) test(`startup survives hierarchy invalidation when the claim is ${phase}`, async () => {
  const f = fixture(); await dispatchFixture(f);
  const hierarchy = await hierarchyFixture(f);
  const claim = f.rt.beads.claim;
  f.rt.beads.claim = async (id, who, check) => {
    if (phase === 'export') hierarchy.start();
    const out = await claim(id, who, check);
    if (phase === 'applied') hierarchy.start();
    setImmediate(() => hierarchy.settle());
    return out;
  };
  const out = await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' });
  assert.equal(f.doc().workerLaunches[out.launch_id].state, 'launched');
  assert.equal(f.live.a.assignee, 'aw:worker-1');
});

test('reviewer startup waits for hierarchy invalidation after its admission reservation', async () => {
  const f = fixture(); reviewFixture(f); await dispatchFixture(f);
  const hierarchy = await hierarchyFixture(f);
  const mutate = f.rt.metadata.mutate;
  let started = false;
  f.rt.metadata.mutate = fn => {
    const result = mutate(fn);
    if (!started && Object.values(f.doc().workerLaunches).some(l => l.state === 'binding' && l.role === 'reviewer')) {
      started = true;
      hierarchy.start();
      setImmediate(() => hierarchy.settle());
    }
    return result;
  };
  const out = await reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' });
  assert.equal(f.doc().workerLaunches[out.launch_id].state, 'launched');
  assert.equal(f.doc().reviews[out.review_id].state, 'in_review');
});

test('a post-claim hierarchy timeout retains a confirmed claim without an uncertain launch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); await dispatchFixture(f);
  let reached;
  const reading = new Promise(resolve => { reached = resolve; });
  const claim = f.rt.beads.claim;
  f.rt.beads.claim = async (...args) => {
    const out = await claim(...args);
    f.rt.snapshots.hierarchyCurrent = false;
    f.rt.snapshots.refresh = () => { reached(); return new Promise(() => {}); };
    return out;
  };
  const result = workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' }).catch(error => error);
  await reading;
  t.mock.timers.tick(10000);
  const error = await result;
  assert.match(error.message, /already claimed.*Resume this session.*do not spawn/);
  assert.doesNotMatch(error.message, /uncertain|Nothing was changed|safe to retry/i);
  const launch = Object.values(f.doc().workerLaunches)[0];
  assert.equal(launch.state, 'claimed');
  assert.equal(launch.claimApplied, true);
  assert.equal(f.live.a.assignee, 'aw:worker-1');
  assert.equal(capacity(f.rt).used, 1);
});

test('a reviewer post-admission hierarchy timeout cancels its definite failed startup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); reviewFixture(f); await dispatchFixture(f);
  let reached;
  const reading = new Promise(resolve => { reached = resolve; });
  const mutate = f.rt.metadata.mutate;
  let started = false;
  f.rt.metadata.mutate = fn => {
    const out = mutate(fn);
    if (!started && Object.values(f.doc().workerLaunches).some(l => l.state === 'binding' && l.role === 'reviewer')) {
      started = true;
      f.rt.snapshots.hierarchyCurrent = false;
      f.rt.snapshots.refresh = () => { reached(); return new Promise(() => {}); };
    }
    return out;
  };
  const result = reviews.requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review' }).catch(error => error);
  await reading;
  t.mock.timers.tick(10000);
  assert.match((await result).message, /safe to try again/);
  assert.equal(Object.values(f.doc().workerLaunches)[0].state, 'refused');
  assert.equal(Object.values(f.doc().reviews)[0].state, 'cancelled');
  assert.equal(capacity(f.rt).used, 0);
});

test('create validation errors preserve beads array field paths', async () => {
  const f = fixture();
  for (const [input, field] of [[{ ref: 'bad ref' }, 'ref'], [{ hold: 'yes' }, 'hold'], [{ status: 'invalid' }, 'status']]) {
    await assert.rejects(createBeads(f.rt, f.actor(), { beads: [{ title: 'Work', ...input }] }), error => {
      assert.ok(error.message.startsWith(`beads[0].${field}`), error.message);
      return true;
    });
  }
});

test('updating and finishing evidence immediately enrolls PRs without a GitHub lookup', async () => {
  const f = mergeFixture();
  const url = 'https://github.com/example/repo/pull/42';
  await updateBead(f.rt, f.actor(), { bead_id: 'a', add_evidence: [{ kind: 'pr', label: 'Implementation', url: url + '/files' }] });
  assert.equal(f.doc().prLabels[url].source, 'bead-evidence');
  assert.equal(f.doc().prLabels[url].stateCheckedAt, null);
  assert.deepEqual(f.doc().prLabels[url].beadIds, ['a']);
  await finishBead(f.rt, f.actor(), { bead_id: 'b', outcome: 'dropped', summary: 'No longer needed', evidence: [{ kind: 'note', label: 'Related PR', url }] });
  assert.deepEqual(f.doc().prLabels[url].beadIds, ['a', 'b']);
  assert.equal(f.doc().prLabels[url].stateCheckedAt, null);
});

test('a move into another hive must land inside one of that hive’s clusters', async () => {
  const f = fixture();
  await f.rt.snapshots.refresh();
  f.rt.metadata.mutate(d => { d.bindings.other = [{ id: 'coord', active: true, sessionId: 'queen', role: 'coordinator', beadId: 'other-ws' }]; });
  const both = f.actor();
  f.rt.beads.update = async (id, patch, who, check) => { check?.({ issues: Object.values(f.live), errors: [] }); };
  await assert.rejects(updateBead(f.rt, both, { bead_id: 'a', parent_id: 'other-root' }), err => /must sit inside a cluster/.test(err.message) && /other-ws/.test(err.message) && !/- ws "ws"/.test(err.message));
  await updateBead(f.rt, both, { bead_id: 'a', parent_id: 'other-ws' });
});

test('a launch carries its cell\'s originating topic into the brief, including later launches', async () => {
  const f = fixture(0);
  await dispatchFixture(f);
  const intents = [];
  const spawn = f.host.sessions.spawn;
  f.host.sessions.spawn = async opts => { intents.push(opts.intent); return spawn(opts); };
  f.rt.metadata.mutate(d => { d.threads.cell = { thr_0123456789ab: { id: 'thr_0123456789ab', cellId: 'cell', title: 'Compaction labels', beadId: 'ws', origin: 'new', count: 0 }, thr_ba9876543210: { id: 'thr_ba9876543210', cellId: 'cell', title: 'Private', origin: 'request', count: 0 } }; });
  await assert.rejects(workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build it', thread_id: 'thr_ba9876543210' }), /human can see/);
  const out = await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build it', thread_id: 'thr_0123456789ab' });
  assert.equal(f.doc().originTopics.a.threadId, 'thr_0123456789ab');
  assert.match(intents.at(-1), /continues the conversation topic "Compaction labels" \(thread_id thr_0123456789ab\)/);
  await workers.spawnWorker(f.rt, f.host, f.actor(out.session_id), { bead_id: 'a', intent: 'check' }, { role: 'investigator' });
  assert.match(intents.at(-1), /thread_id "thr_0123456789ab"/);
  await workers.spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'b', intent: 'build it' });
  assert.doesNotMatch(intents.at(-1), /continues the conversation topic/);
});

import { createApprovalFollow } from '../server/approval-follow.js';
import { staleApprovals } from '../server/review-state.js';
const staleOf = (doc, review) => staleApprovals(doc, review.workBeadId);
const FOLLOW_PR = 'https://github.com/psjamesh/agent-wrangler-hive/pull/321';
const OLD_HEAD = '1'.repeat(40);
const NEW_HEAD = '2'.repeat(40);
const PURE = { pure: true, commits: 2, output: '1:  1111111 = 1:  2222222 Change two\n2:  3333333 = 2:  4444444 Add c', baseRef: 'main', baseSha: '9'.repeat(40) };
async function approvedThenMoved({ since = 1 } = {}) {
  const f = holderFixture('claude'); await launchRecording(f);
  f.doc().prLabels = { [FOLLOW_PR]: { url: FOLLOW_PR, state: 'OPEN', headSha: OLD_HEAD, stateCheckedAt: Date.now(), associations: [{ cellId: 'cell', beadId: 'a', kind: 'binding' }] } };
  const out = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review', commit: OLD_HEAD });
  await reviews.reviewVerdict(f.rt, f.host, f.worker(out.session_id), { bead_id: 'a', verdict: 'approved', summary: 'Looks right', commit: OLD_HEAD });
  f.rt.metadata.mutate(d => {
    Object.assign(d.prLabels[FOLLOW_PR], { headSha: NEW_HEAD, previousHeads: [OLD_HEAD], stateCheckedAt: Date.now() + 1000 });
    if (since) d.approvalFollow = { since };
  });
  f.sent.length = 0;
  f.compared = [];
  f.follow = (result = PURE) => createApprovalFollow({ runtime: f.rt, host: f.host, compare: async args => { f.compared.push(args); if (result instanceof Error) throw result; return typeof result === 'function' ? result(args) : result; } });
  const merge = head => updateBead(f.rt, f.actor(), { bead_id: 'a', add_evidence: [{ kind: 'merge', label: 'PR merged', url: FOLLOW_PR, merged_head: head }] });
  return { f, out, record: () => f.doc().reviews[out.review_id], merge };
}

test('a pure rebase carries the approval forward with a receipt and the merge gate follows the new head', async () => {
  const { f, out, record, merge } = await approvedThenMoved();
  assert.equal(record().prUrl, FOLLOW_PR, 'the verdict pins the PR observed at the approved head');
  assert.ok(staleOf(f.doc(), record()));
  await assert.rejects(merge(NEW_HEAD), /approved review commit/, 'a moved head is not approved before the check');
  await f.follow().run();
  assert.deepEqual(f.compared.map(c => [c.prUrl, c.oldHead, c.newHead]), [[FOLLOW_PR, OLD_HEAD, NEW_HEAD]]);
  const r = record();
  assert.equal(r.state, 'approved');
  assert.equal(r.commit, NEW_HEAD);
  assert.equal(r.round, 2);
  assert.equal(r.reviewerSessionId, out.session_id);
  assert.equal(r.history[0].commit, OLD_HEAD);
  assert.equal(r.history[0].verdict.by, out.session_id);
  assert.deepEqual([r.carry.from, r.carry.to, r.carry.baseRef, r.carry.rangeDiff], [OLD_HEAD, NEW_HEAD, 'main', PURE.output]);
  assert.equal(r.follow.state, 'carried');
  assert.equal(staleOf(f.doc(), r), null);
  const receipt = f.live.a.metadata.hive_evidence.find(e => /pure rebase carried forward/.test(e.label));
  assert.ok(receipt);
  for (const text of [OLD_HEAD, NEW_HEAD, '1:  1111111 = 1:  2222222 Change two']) assert.ok(receipt.detail.includes(text), text);
  assert.ok(f.sent.some(m => m.sid === 'queen' && /No re-review needed/.test(m.text)));
  assert.ok(f.sent.some(m => m.sid === 'builder' && /carried forward/.test(m.text)));
  assert.ok(!f.sent.some(m => m.sid === out.session_id), 'the reviewer is not asked again');
  await assert.rejects(merge(OLD_HEAD), /approved review commit/);
  await merge(NEW_HEAD);
  await f.follow().run();
  assert.equal(f.compared.length, 1);
});

for (const [name, result] of [['changed patches', { ...PURE, pure: false, output: '1:  1111111 ! 1:  2222222 Change two' }], ['a failed comparison', new Error('fetch failed')]]) {
  test(`${name} reopen a round with the retained reviewer, once`, async () => {
    const { f, out, record, merge } = await approvedThenMoved();
    const follow = f.follow(result);
    await Promise.all([follow.run(), follow.run()]);
    await follow.run();
    const r = record();
    assert.equal(r.state, 'in_review');
    assert.equal(r.round, 2);
    assert.equal(r.commit, NEW_HEAD);
    assert.equal(r.history[0].commit, OLD_HEAD);
    assert.equal(r.follow.state, 'reopened');
    assert.equal(f.compared.length, 1);
    assert.equal(f.launched.length, 1, 'no new reviewer session');
    const mail = f.sent.filter(m => m.sid === out.session_id);
    assert.equal(mail.length, 1);
    assert.match(mail[0].text, new RegExp(`round 2, commit ${NEW_HEAD}`));
    assert.ok(f.sent.some(m => m.sid === 'queen' && /reopened review round 2/.test(m.text)));
    assert.equal(staleOf(f.doc(), r), null);
    await assert.rejects(merge(NEW_HEAD), /approved review commit/);
    await reviews.reviewVerdict(f.rt, f.host, f.worker(out.session_id), { bead_id: 'a', verdict: 'approved', summary: 'Still right', commit: NEW_HEAD });
    await merge(NEW_HEAD);
  });
}

function withInfoMail(f) {
  f.host.version = '2.9.0';
  f.host.mail = { send: async (sid, text, opts) => { f.sent.push({ sid, text, type: opts.type }); return { id: 'm' }; } };
  const deliver = f.host.deliver;
  f.host.deliver = async (sid, text) => { const r = await deliver(sid, text); f.sent.at(-1).type = 'action'; return r; };
}

test('on a host with info mail, a carried approval tells the queen and builder by info mail', async () => {
  const { f } = await approvedThenMoved();
  withInfoMail(f);
  await f.follow().run();
  const notes = f.sent.filter(m => /No re-review needed/.test(m.text));
  assert.ok(notes.length);
  assert.ok(notes.every(m => m.type === 'info'));
});

test('on a host with info mail, a reopened round is info for the queen and action for the reviewer', async () => {
  const { f, out } = await approvedThenMoved();
  withInfoMail(f);
  await f.follow({ ...PURE, pure: false }).run();
  assert.equal(f.sent.find(m => m.sid === out.session_id).type, 'action');
  assert.equal(f.sent.find(m => m.sid === 'queen' && /reopened review round 2/.test(m.text)).type, 'info');
});

test('on a host with info mail, a queen-run reopen whose reviewer mail is uncertain is action for the queen', async () => {
  const { f, out } = await approvedThenMoved();
  withInfoMail(f);
  f.board.get('builder').archived = true;
  const deliver = f.host.deliver;
  f.host.deliver = async (sid, text) => { if (sid === out.session_id) throw new Error('reviewer unreachable'); return deliver(sid, text); };
  await f.follow({ ...PURE, pure: false }).run();
  const note = f.sent.find(m => m.sid === 'queen' && /reopened review round 2/.test(m.text));
  assert.equal(note.type, 'action');
  assert.match(note.text, /Reviewer mail uncertain: .*reviewer unreachable/);
});

test('a content change launches a new reviewer when none is retained', async () => {
  const { f, out, record } = await approvedThenMoved();
  f.board.get(out.session_id).archived = true;
  await f.follow({ ...PURE, pure: false }).run();
  assert.equal(record().state, 'approved', 'the old review keeps its history');
  assert.equal(record().follow.state, 'reopened');
  assert.equal(f.launched.length, 2);
  const fresh = Object.values(f.doc().reviews).find(r => r.id !== out.review_id);
  assert.equal(fresh.commit, NEW_HEAD);
  assert.ok(['requested', 'in_review'].includes(fresh.state));
  assert.equal(fresh.requestedBy, 'builder');
  assert.match(f.launched[1].intent, new RegExp(NEW_HEAD));
});

test('a cell with several PRs keeps each review round, verdict and merge gate with its own PR', async () => {
  const { reviewFields } = await import('../server/review-state.js');
  const f = holderFixture('claude'); await launchRecording(f);
  const SECOND_PR = 'https://github.com/psjamesh/agent-wrangler-hive/pull/322';
  const FOREIGN_PR = 'https://github.com/psjamesh/agent-wrangler-hive/pull/323';
  const SECOND_HEAD = '5'.repeat(40);
  const linked = beadId => [{ cellId: 'cell', beadId, kind: 'binding' }];
  f.doc().prLabels = {
    [FOLLOW_PR]: { url: FOLLOW_PR, state: 'OPEN', headSha: OLD_HEAD, stateCheckedAt: Date.now(), associations: linked('a') },
    [SECOND_PR]: { url: SECOND_PR, state: 'OPEN', headSha: '6'.repeat(40), stateCheckedAt: Date.now(), associations: linked('a') },
    [FOREIGN_PR]: { url: FOREIGN_PR, state: 'OPEN', headSha: '7'.repeat(40), stateCheckedAt: Date.now(), associations: linked('b') },
  };
  const out = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review', commit: OLD_HEAD });
  assert.equal(out.pr_url, FOLLOW_PR, 'the PR is inferred from the commit');
  assert.ok(f.launched[0].intent.includes(FOLLOW_PR));
  await reviews.reviewVerdict(f.rt, f.host, f.worker(out.session_id), { bead_id: 'a', verdict: 'approved', summary: 'First PR right', commit: OLD_HEAD });
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'second', commit: SECOND_HEAD, pr_url: FOREIGN_PR, reviewer_session_id: out.session_id }), /not linked to this cell/);
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'second', commit: SECOND_HEAD, pr_url: 'not a url', reviewer_session_id: out.session_id }), /GitHub pull request URL/);
  f.sent.length = 0;
  const round = await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'second', commit: SECOND_HEAD, pr_url: SECOND_PR, reviewer_session_id: out.session_id });
  assert.equal(round.pr_url, SECOND_PR);
  const record = () => f.doc().reviews[out.review_id];
  assert.equal(record().prUrl, SECOND_PR);
  assert.equal(record().history[0].prUrl, FOLLOW_PR, 'the earlier round keeps its own PR');
  assert.ok(f.sent.some(m => m.sid === out.session_id && m.text.includes(SECOND_PR)));
  const verdict = await reviews.reviewVerdict(f.rt, f.host, f.worker(out.session_id), { bead_id: 'a', verdict: 'approved', summary: 'Second PR right', commit: SECOND_HEAD });
  assert.equal(verdict.pr_url, SECOND_PR);
  f.rt.metadata.mutate(d => Object.assign(d.prLabels[SECOND_PR], { headSha: SECOND_HEAD, stateCheckedAt: Date.now() + 1000 }));
  const fields = reviewFields(f.rt, 'a');
  assert.equal(fields.reviewState, 'approved');
  assert.deepEqual(fields.reviewPrs.map(pr => [pr.url, pr.state, pr.commit]), [[FOLLOW_PR, 'approved', OLD_HEAD], [SECOND_PR, 'approved', SECOND_HEAD]]);
  const merge = (url, head) => updateBead(f.rt, f.actor(), { bead_id: 'a', add_evidence: [{ kind: 'merge', label: 'PR merged', url, merged_head: head }] });
  await assert.rejects(merge(SECOND_PR, OLD_HEAD), /approved review commit of that PR/);
  const THIRD_PR = 'https://github.com/psjamesh/agent-wrangler-hive/pull/324';
  f.rt.metadata.mutate(d => { d.prLabels[THIRD_PR] = { url: THIRD_PR, state: 'OPEN', headSha: '8'.repeat(40), stateCheckedAt: Date.now(), associations: linked('a') }; });
  await assert.rejects(merge(THIRD_PR, SECOND_HEAD), /approved review commit of that PR/, 'an unreviewed linked PR cannot use another PR approval');
  await merge(FOLLOW_PR, OLD_HEAD);
  await merge(SECOND_PR, SECOND_HEAD);
});

for (const [name, result] of [['pure rebase', PURE], ['content change', { ...PURE, pure: false, output: '1:  1111111 ! 1:  2222222 Change two' }]]) {
  test(`a ${name} of an earlier-approved PR is followed from its own round and leaves the other PR approved`, async () => {
    const { reviewFields } = await import('../server/review-state.js');
    const { f, out, record } = await approvedThenMoved();
    const SECOND_PR = 'https://github.com/psjamesh/agent-wrangler-hive/pull/322';
    const SECOND_HEAD = '5'.repeat(40);
    f.rt.metadata.mutate(d => {
      Object.assign(d.prLabels[FOLLOW_PR], { headSha: OLD_HEAD, previousHeads: [] });
      d.prLabels[SECOND_PR] = { url: SECOND_PR, state: 'OPEN', headSha: SECOND_HEAD, stateCheckedAt: Date.now(), associations: [{ cellId: 'cell', beadId: 'a', kind: 'binding' }] };
    });
    await reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'second', commit: SECOND_HEAD, reviewer_session_id: out.session_id });
    await reviews.reviewVerdict(f.rt, f.host, f.worker(out.session_id), { bead_id: 'a', verdict: 'approved', summary: 'Second PR right', commit: SECOND_HEAD });
    assert.equal(record().prUrl, SECOND_PR);
    f.rt.metadata.mutate(d => Object.assign(d.prLabels[FOLLOW_PR], { headSha: NEW_HEAD, previousHeads: [OLD_HEAD], stateCheckedAt: Date.now() + 1000 }));
    assert.deepEqual(reviewFields(f.rt, 'a').reviewStale.prs.map(pr => [pr.url, pr.approved]), [[FOLLOW_PR, OLD_HEAD]]);
    f.sent.length = 0;
    await f.follow(result).run();
    assert.deepEqual(f.compared.map(c => [c.prUrl, c.oldHead, c.newHead]), [[FOLLOW_PR, OLD_HEAD, NEW_HEAD]]);
    const r = record();
    assert.equal(r.round, 3);
    assert.equal(r.commit, NEW_HEAD);
    assert.equal(r.prUrl, FOLLOW_PR);
    assert.equal(r.history[1].prUrl, SECOND_PR);
    const states = Object.fromEntries(reviewFields(f.rt, 'a').reviewPrs.map(pr => [pr.url, pr.state]));
    if (result.pure) {
      assert.equal(r.state, 'approved');
      assert.deepEqual(r.verdict.carriedFrom, { round: 1, commit: OLD_HEAD, by: out.session_id });
      assert.deepEqual(states, { [FOLLOW_PR]: 'approved', [SECOND_PR]: 'approved' });
    } else {
      assert.equal(r.state, 'in_review');
      assert.ok(f.sent.some(m => m.sid === out.session_id && m.text.includes(FOLLOW_PR)));
      assert.deepEqual(states, { [FOLLOW_PR]: 'in_review', [SECOND_PR]: 'approved' });
    }
  });
}

test('approvals already stale when automatic follow-up first runs are left for a manual re-review', async () => {
  const { f, record } = await approvedThenMoved({ since: 0 });
  const follow = f.follow();
  await follow.run();
  assert.equal(record().follow.state, 'baseline');
  await follow.run();
  assert.equal(f.compared.length, 0);
  assert.equal(record().commit, OLD_HEAD);
  assert.ok(f.doc().approvalFollow.since);
  f.rt.metadata.mutate(d => { Object.assign(d.prLabels[FOLLOW_PR], { headSha: '3'.repeat(40), previousHeads: [NEW_HEAD, OLD_HEAD], stateCheckedAt: Date.now() + 2000 }); });
  await follow.run();
  assert.equal(f.compared.length, 0, 'the pre-existing approval stays manual even after another push');
  assert.equal(f.launched.length, 1);
});

test('a head GitHub reports as moved again is followed at its newer head, not reviewed now', async () => {
  const { f, record } = await approvedThenMoved();
  await f.follow(Object.assign(new Error('The PR head is now 3333333'), { code: 'moved' })).run();
  assert.equal(record().state, 'approved');
  assert.equal(record().commit, OLD_HEAD);
  assert.equal(record().follow.state, 'superseded');
  assert.equal(f.sent.length, 0);
});

test('a head that moves again during the comparison is never carried', async () => {
  const { f, record } = await approvedThenMoved();
  await f.follow(() => {
    f.rt.metadata.mutate(d => { d.prLabels[FOLLOW_PR].headSha = '3'.repeat(40); });
    return PURE;
  }).run();
  assert.equal(record().commit, OLD_HEAD);
  assert.equal(record().follow.state, 'superseded');
  assert.ok(!f.live.a.metadata.hive_evidence?.some(e => /carried forward/.test(e.label)));
});

test('a pure rebase whose receipt cannot be recorded reopens review instead of carrying silently', async () => {
  const { f, record } = await approvedThenMoved();
  f.live.a.metadata.hive_evidence = Array.from({ length: 50 }, (_, i) => ({ label: `note ${i}`, kind: 'note', detail: '' }));
  await f.follow().run();
  assert.equal(record().state, 'in_review');
  assert.equal(record().commit, NEW_HEAD);
  assert.match(record().follow.reason, /could not record the carry receipt/);
});

test('a re-review interrupted by a restart is resumed once, not abandoned', async () => {
  const { f, out, record } = await approvedThenMoved();
  const { followKey } = await import('../server/approval-follow.js');
  f.rt.metadata.mutate(d => { d.reviews[out.review_id].follow = { key: followKey(d.reviews[out.review_id], NEW_HEAD), state: 'reopening', reason: 'git range-diff shows changed commits.', owner: 'previous-process', at: Date.now() }; });
  const follow = f.follow();
  await follow.run();
  await follow.run();
  assert.equal(f.compared.length, 0, 'the decision already made is not recomputed');
  assert.equal(record().state, 'in_review');
  assert.equal(record().commit, NEW_HEAD);
  assert.equal(record().follow.state, 'reopened');
  assert.equal(f.sent.filter(m => m.sid === out.session_id).length, 1);
});

test('carry keeps evidence the builder writes while the receipt is being recorded', async () => {
  const { f, record } = await approvedThenMoved();
  const show = f.rt.beads.show;
  let concurrent = null;
  f.rt.beads.show = async id => {
    const snapshot = await show(id);
    if (id === 'a' && !concurrent) concurrent = updateBead(f.rt, f.worker('builder'), { bead_id: 'a', add_evidence: [{ kind: 'note', label: 'Concurrent builder evidence' }] });
    return snapshot;
  };
  await f.follow().run();
  await concurrent;
  const labels = f.live.a.metadata.hive_evidence.map(e => e.label);
  assert.ok(labels.includes('Concurrent builder evidence'));
  assert.ok(labels.some(label => /pure rebase carried forward/.test(label)));
  assert.equal(record().commit, NEW_HEAD);
});

test('a holder review launch is refused when the builder releases after the reviewer admission read', async () => {
  const f = holderFixture('codex'); await launchRecording(f);
  f.rt.beads.writeJobs = 0;
  f.rt.beads.hierarchy = { generation: 0, writing: false };
  const mutate = f.rt.metadata.mutate;
  let released = false;
  f.rt.metadata.mutate = (fn) => {
    const out = mutate(fn);
    if (!released && Object.values(f.doc().workerLaunches).some((l) => l.role === 'reviewer' && l.state === 'binding')) {
      released = true;
      f.live.a.assignee = null; f.live.a.status = 'open';
      f.rt.beads.writeJobs += 1;
    }
    return out;
  };
  await assert.rejects(reviews.requestReview(f.rt, f.host, f.worker('builder'), { bead_id: 'a', intent: 'review' }), /coordinator|queen|attach/i);
  assert.equal(released, true);
});

test('worker resume uses its admission read for helper authority inside the claim', async () => {
  const f = fixture(8);
  f.board.set('worker-1', { sessionId: 'worker-1', taskId: 'task', status: 'idle' });
  f.doc().bindings.cell = [{ sessionId: 'worker-1', beadId: 'b', role: 'investigator', helper: true, active: true }];
  f.doc().workerLaunches.wl = { id: 'wl', cellId: 'cell', taskId: 'task', beadId: 'a', sessionId: 'worker-1', requestedBy: 'queen', role: 'worker', state: 'launched' };
  f.live.a.assignee = 'aw:worker-1'; f.live.a.status = 'in_progress';
  const result = await workers.workerLaunchContext({ sid: 'worker-1', task: { id: 'task' }, reason: 'resume', host: f.host });
  assert.equal(result?.refuse, undefined);
});

test('helper startup notices a claim release that followed its admission read', async () => {
  const f = holderFixture();
  f.rt.beads.hierarchy = { generation: 0, writing: false };
  f.rt.beads.writeJobs = 0;
  f.doc().workerLaunches.wl = { id: 'wl', cellId: 'cell', taskId: 'task', beadId: 'a', sessionId: 'helper', requestedBy: 'builder', role: 'investigator', state: 'binding' };
  const mutate = f.rt.metadata.mutate;
  let changed = false;
  f.rt.metadata.mutate = (fn) => {
    const out = mutate(fn);
    if (!changed && f.doc().workerLaunches.wl.state === 'binding') {
      changed = true;
      f.live.a.assignee = null; f.live.a.status = 'open';
      f.rt.beads.writeJobs += 1;
    }
    return out;
  };
  const result = await workers.workerLaunchContext({ sid: 'helper', task: { id: 'task' }, reason: 'spawn', ext: { workerLaunchId: 'wl' }, host: f.host });
  assert.match(result?.refuse || '', /queen|coordinator|hold/i);
});
