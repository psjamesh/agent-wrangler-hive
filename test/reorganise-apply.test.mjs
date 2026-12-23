import test from 'node:test';
import assert from 'node:assert/strict';
import { pickupFixture } from './helpers/pickup.mjs';
import { fakeRestructure } from './helpers/reorganise.mjs';
import { BeadsError } from '../server/beads.js';
import { inheritedWorkerProfile } from '../server/pickup.js';
import { applyReorganisation, recoverReorganiseSettings } from '../server/reorganise-apply.js';
import { reorgScope, baseOf, checkPlan } from '../public/reorganise-plan.js';

function fixture() {
  const f = pickupFixture();
  const { live } = f;
  let version = 0;
  const raw = (id, parentId, extra = {}) => ({ id, title: id, status: 'open', updated_at: `r${++version}`, metadata: { hive_kind: 'work' }, dependencies: [{ issue_id: id, depends_on_id: parentId, type: 'parent-child' }], ...extra });
  const cluster = (id, parentId, title) => raw(id, parentId, { title, issue_type: 'epic', metadata: { hive_kind: 'workstream' } });
  live.ws.title = 'Head';
  live.ui = cluster('ui', 'ws', 'UI');
  live.old = cluster('old', 'ws', 'Old');
  live.recurring = cluster('recurring', 'ws', 'Weekly releases');
  live.deep = cluster('deep', 'ui', 'Deep');
  live.done = raw('done', 'old', { status: 'closed' });
  const homes = ['ws', 'ui', 'old', 'deep'];
  for (let i = 1; i <= 6; i += 1) live[`c${i}`] = raw(`c${i}`, homes[i % homes.length]);
  live.a.dependencies[0].depends_on_id = 'ui';
  live.c3.assignee = 'aw:worker-1';
  live.c3.status = 'in_progress';
  live.c3.metadata.hive_evidence = JSON.stringify([{ label: 'PR opened' }]);
  live.c2.metadata.hive_pickup = JSON.stringify({ automatic: true, held: false });
  f.board.set('worker-1', { sessionId: 'worker-1', taskId: 'task', status: 'working' });
  fakeRestructure(f);
  f.rt.metadata.mutate((d) => {
    d.beadLayout = { cell: { c3: { q: 9, r: 9 }, ws: { q: 0, r: 0 } } };
    Object.assign(d, { arrangeAspect: {}, archived: {} });
    d.threads = { cell: { thr_1: { id: 'thr_1', beadId: 'c1' }, thr_2: { id: 'thr_2', beadId: 'old' } } };
  });
  return f;
}

async function proposal(f, raw, headId = 'ws') {
  await f.rt.snapshots.refresh();
  const beads = f.rt.snapshots.graph.beads;
  const scope = reorgScope(beads, headId);
  const { ok, errors, plan } = checkPlan(beads, scope, raw);
  assert.ok(ok, errors.join(' '));
  return { plan, base: baseOf(scope) };
}

const split = {
  summary: 'By layer',
  clusters: [
    { id: 'ui', title: 'Interface' },
    { key: 'n1', parent: 'ws', title: 'Storage', rationale: 'Where data lives' },
  ],
  moves: [
    ...['c2', 'c3'].map(id => ({ id, to: 'ui' })),
    ...['b', 'c4', 'c5', 'c6'].map(id => ({ id, to: '~reorg:n1' })),
  ],
};
const merging = { ...split, merges: [{ from: 'old', to: '~reorg:n1' }] };
const args = (f, p) => ({ cell: f.doc().cells.cell, headId: p.base.headId, plan: p.plan, base: p.base, label: 'A' });

test('applying moves, renames, creates and closes, preserving ids, claims and evidence', async () => {
  const f = fixture();
  f.live.old.metadata.hive_pickup = { workerProfile: f.profile, briefTemplate: 'Use the storage guide.', auto: true };
  const p = await proposal(f, merging);
  const before = structuredClone(f.live.c3);
  const out = await applyReorganisation(f.rt, f.host, args(f, p));
  assert.equal(out.applied, true);
  const g = f.graph().beads;
  const fresh = out.created.n1;
  assert.equal(g[fresh].title, 'Storage');
  assert.equal(g[fresh].goal, 'Where data lives');
  assert.equal(g[fresh].kind, 'workstream');
  assert.equal(g[fresh].parentId, 'ws');
  assert.equal(g.ui.title, 'Interface');
  for (const id of ['a', 'c1', 'c2', 'c3']) assert.equal(g[id].parentId, 'ui');
  for (const id of ['b', 'c4', 'c5', 'c6']) assert.equal(g[id].parentId, fresh);
  assert.equal(g.old.status, 'closed');
  assert.equal(g.old.outcome, 'superseded');
  assert.equal(g.old.closeReason, `superseded: Merged into ${fresh} (${out.op_id})`);
  assert.equal(g.deep.parentId, 'ui');
  assert.equal(g.deep.status, 'open');
  assert.equal(g.recurring.status, 'open');
  assert.deepEqual(g[fresh].pickup, { workerProfile: f.profile, briefTemplate: 'Use the storage guide.', auto: true });
  assert.equal(g.old.pickup.workerProfile, undefined);
  assert.equal(g.done.parentId, 'old');
  assert.equal(g.done.status, 'closed');
  assert.equal(f.live.c3.assignee, before.assignee);
  assert.equal(f.live.c3.status, 'in_progress');
  assert.deepEqual(f.live.c3.metadata, before.metadata);
  assert.equal(g.c2.pickup.automatic, true);
  assert.ok(Number.isInteger(f.doc().beadLayout.cell.c3?.q), 'c3 is saved at the hex the preview drew it on');
  assert.notDeepEqual(f.doc().beadLayout.cell.c3, { q: 9, r: 9 });
  assert.deepEqual(f.doc().beadLayout.cell.ws, { q: 0, r: 0 });
  assert.equal(f.doc().threads.cell.thr_1.beadId, 'c1');
  assert.equal(f.doc().threads.cell.thr_2.beadId, fresh);
  const op = f.doc().operations[out.op_id];
  assert.equal(op.kind, 'reorganise');
  assert.equal(op.state, 'applied');
  assert.deepEqual(f.calls, ['createMany', 'restructure']);
  const toWorker = f.delivered.find((d) => d.id === 'worker-1');
  assert.match(toWorker.message, /c3 "c3" is now in ui "Interface"/);
  const toQueen = f.delivered.find((d) => d.id === 'queen');
  assert.match(toQueen.message, /reorganised the ws "Head" cluster/);
  assert.match(toQueen.message, /merged "Old"/);
});

test('edits made while comparing are kept when the proposal is confirmed', async () => {
  const f = fixture();
  const p = await proposal(f, split);
  const cell = (id, parentId) => ({ ...structuredClone(f.live.c6), id, title: id, dependencies: [{ issue_id: id, depends_on_id: parentId, type: 'parent-child' }] });
  f.live.c7 = cell('c7', 'ws');
  f.live.c8 = cell('c8', 'old');
  delete f.live.c5;
  f.live.c4.dependencies[0].depends_on_id = 'old';
  f.live.ui.title = 'Screens';
  await f.rt.snapshots.refresh();
  const out = await applyReorganisation(f.rt, f.host, args(f, p));
  assert.equal(out.rebased, true);
  assert.equal(out.stale, true);
  const g = f.graph().beads;
  assert.equal(g.ui.title, 'Screens');
  assert.equal(g.c4.parentId, 'old');
  assert.equal(g.old.status, 'open');
  assert.equal(g.c7.parentId, 'ws');
  assert.equal(g.c8.parentId, 'old');
  assert.equal(g.c6.parentId, out.created.n1);
  assert.equal(g.c5, undefined);
});

test('a removed destination makes the proposal unfit and prevents writes', async () => {
  const f = fixture();
  const p = await proposal(f, { summary: 'Move work to storage', moves: [{ id: 'b', to: 'old' }] });
  f.live.old.status = 'closed';
  await f.rt.snapshots.refresh();
  const before = structuredClone(f.live);
  await assert.rejects(applyReorganisation(f.rt, f.host, args(f, p)), (err) => err.code === 'stale');
  assert.deepEqual(f.live, before);
  assert.deepEqual(f.calls, []);
});

test('a change between creating the new clusters and moving the work removes them again', async () => {
  const f = fixture();
  const p = await proposal(f, split);
  const snapshot = structuredClone(f.live);
  f.behaviour.beforeRestructureCheck = () => { f.live.c3.status = 'closed'; snapshot.c3.status = 'closed'; };
  await assert.rejects(applyReorganisation(f.rt, f.host, args(f, p)), (err) => err.code === 'stale');
  assert.deepEqual(f.live, snapshot);
  assert.deepEqual(f.calls, ['createMany', 'restructure', 'deleteMany:new-1']);
});

test('a failed transaction leaves every cell where it was', async () => {
  const f = fixture();
  const p = await proposal(f, split);
  const snapshot = structuredClone(f.live);
  f.behaviour.restructure = new BeadsError('failed', 'Reorganising the cluster failed: line 3 refused');
  await assert.rejects(applyReorganisation(f.rt, f.host, args(f, p)), /line 3 refused/);
  assert.deepEqual(f.live, snapshot);
  const op = Object.values(f.doc().operations).find((o) => o.kind === 'reorganise');
  assert.equal(op.state, 'error');
});

test('an uncertain transaction keeps the new clusters and leaves the operation for reconciliation', async () => {
  const f = fixture();
  const p = await proposal(f, split);
  f.behaviour.restructure = new BeadsError('uncertain', 'did not finish in time');
  await assert.rejects(applyReorganisation(f.rt, f.host, args(f, p)), (err) => err.code === 'uncertain');
  assert.ok(f.live['new-1']);
  assert.deepEqual(f.calls, ['createMany', 'restructure']);
  const op = Object.values(f.doc().operations).find((o) => o.kind === 'reorganise');
  assert.equal(op.state, 'uncertain');
});

test('a cell about to be picked up is not moved under a different worker profile', async () => {
  const f = fixture();
  f.live.ui.metadata.hive_pickup = JSON.stringify({ workerProfile: { agent: 'claude', model: 'sonnet' } });
  f.live.c4.metadata.hive_pickup = JSON.stringify({ automatic: true, held: false, armed: { at: 1, by: 'aw:queen' } });
  f.live.c4.dependencies = [{ issue_id: 'c4', depends_on_id: 'ui', type: 'parent-child' }];
  const p = await proposal(f, split);
  await assert.rejects(applyReorganisation(f.rt, f.host, args(f, p)), (err) => err.code === 'refused' && /about to start/.test(err.message));
  assert.deepEqual(f.calls, []);
});

test('whole-hive apply nests existing and new clusters while keeping the moved cluster worker profile', async () => {
  const f = fixture();
  f.live.ui.metadata.hive_pickup = { workerProfile: f.profile, briefTemplate: 'Use the UI guide.', auto: false };
  f.live.old.metadata.hive_pickup = { workerProfile: { ...f.profile, agent: 'codex' }, briefTemplate: 'Storage guide.', auto: true };
  const p = await proposal(f, {
    summary: 'Put UI alongside storage',
    clusters: [
      { key: 'child', parent: '~reorg:parent', title: 'Child', rationale: 'Nested work' },
      { key: 'parent', parent: 'root', title: 'Parent', rationale: 'New top-level cluster' },
      { id: 'ui', parent: 'old' },
    ],
    moves: [{ id: 'b', to: '~reorg:child' }],
  }, 'root');
  const out = await applyReorganisation(f.rt, f.host, args(f, p));
  const graph = f.graph();
  assert.equal(graph.beads.ui.parentId, 'old');
  assert.equal(graph.beads.deep.parentId, 'ui');
  assert.equal(graph.beads[out.created.parent].parentId, 'root');
  assert.equal(graph.beads[out.created.child].parentId, out.created.parent);
  assert.equal(graph.beads.b.parentId, out.created.child);
  assert.deepEqual(inheritedWorkerProfile(graph, graph.beads.c1), { profile: f.profile, template: 'Use the UI guide.', auto: false });
  assert.equal(graph.beads.recurring.status, 'open');
});

test('a cluster with no effective profile keeps pickup off under a configured parent', async () => {
  const f = fixture();
  f.live.old.metadata.hive_pickup = { workerProfile: f.profile, briefTemplate: 'Use the storage guide.', auto: true };
  const p = await proposal(f, { summary: 'Nest the UI', clusters: [{ id: 'ui', parent: 'old' }] });
  await applyReorganisation(f.rt, f.host, args(f, p));
  const graph = f.graph();
  assert.deepEqual(inheritedWorkerProfile(graph, graph.beads.c1), { profile: null, template: '', auto: false });
});

test('a failed settings write keeps a journal receipt and is resumed without repeating the merge', async () => {
  const f = fixture();
  f.live.old.metadata.hive_pickup = { workerProfile: f.profile, auto: true };
  const p = await proposal(f, merging);
  const update = f.rt.beads.update;
  f.rt.beads.update = async (id, patch, ...rest) => {
    if (id === 'new-1' && patch.pickup) throw new Error('settings write refused');
    return update(id, patch, ...rest);
  };
  await assert.rejects(applyReorganisation(f.rt, f.host, args(f, p)), (err) => err.code === 'uncertain');
  const doc = f.doc();
  const op = Object.values(doc.operations)[0];
  assert.ok(op.followup);
  assert.equal(f.graph().beads.old.status, 'closed');
  assert.equal(doc.threads.cell.thr_2.beadId, 'old');
  f.rt.beads.update = update;
  await recoverReorganiseSettings(f.rt);
  assert.equal(f.doc().operations[op.id].state, 'applied');
  assert.equal(f.doc().threads.cell.thr_2.beadId, 'new-1');
  assert.deepEqual(f.graph().beads['new-1'].pickup.workerProfile, f.profile);
  assert.deepEqual(f.calls, ['createMany', 'restructure']);
});
