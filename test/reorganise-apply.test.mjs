import test from 'node:test';
import assert from 'node:assert/strict';
import { pickupFixture } from './helpers/pickup.mjs';
import { BeadsError } from '../server/beads.js';
import { applyReorganisation, STALE_PLAN } from '../server/reorganise-apply.js';
import { reorgScope, scopeFingerprint, validatePlan } from '../public/reorganise-plan.js';

const parentOf = (raw) => raw.dependencies.find((d) => d.type === 'parent-child')?.depends_on_id ?? null;

function fixture() {
  const f = pickupFixture();
  const { live } = f;
  let version = 0;
  const raw = (id, parentId, extra = {}) => ({ id, title: id, status: 'open', updated_at: `r${++version}`, metadata: { hive_kind: 'work' }, dependencies: [{ issue_id: id, depends_on_id: parentId, type: 'parent-child' }], ...extra });
  const cluster = (id, parentId, title) => raw(id, parentId, { title, issue_type: 'epic', metadata: { hive_kind: 'workstream' } });
  live.ws.title = 'Head';
  live.ui = cluster('ui', 'ws', 'UI');
  live.old = cluster('old', 'ws', 'Old');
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
  const calls = [];
  const context = () => ({ issues: structuredClone(Object.values(live)), errors: [] });
  let nextId = 0;
  f.behaviour = { restructure: null, beforeRestructureCheck: null };
  Object.assign(f.rt.beads, {
    createMany: async ({ nodes }, actor, opId, check) => {
      calls.push('createMany');
      check(context());
      const ids = {};
      for (const n of nodes) {
        const id = `new-${++nextId}`;
        live[id] = { ...cluster(id, n.parentId, n.title), description: n.goal, metadata: { hive_kind: 'workstream', hive_op: opId, hive_cell: n.cellId } };
        ids[n.key] = id;
      }
      return { ids };
    },
    restructure: async (steps, actor, opId, check) => {
      calls.push('restructure');
      f.behaviour.beforeRestructureCheck?.();
      check(context());
      if (f.behaviour.restructure) throw f.behaviour.restructure;
      for (const s of steps) {
        assert.ok(live[s.id], `${s.id} exists`);
        if (s.op === 'move') {
          assert.equal(parentOf(live[s.id]), s.from);
          assert.ok(live[s.to], `${s.to} exists`);
          live[s.id].dependencies = [{ issue_id: s.id, depends_on_id: s.to, type: 'parent-child' }];
        } else if (s.op === 'rename') live[s.id].title = s.title;
        else if (s.op === 'close') Object.assign(live[s.id], { status: 'closed', close_reason: s.reason });
        live[s.id].updated_at = `r${++version}`;
      }
      return { status: 'ok' };
    },
    deleteMany: async (ids, actor, check) => {
      calls.push(`deleteMany:${ids.join(',')}`);
      check(context());
      for (const id of ids) delete live[id];
      return {};
    },
  });
  f.calls = calls;
  f.rt.metadata.mutate((d) => {
    d.beadLayout = { cell: { c3: { q: 9, r: 9 }, ws: { q: 0, r: 0 } } };
    d.threads = { cell: { thr_1: { id: 'thr_1', beadId: 'c1' } } };
  });
  return f;
}

async function proposal(f, raw) {
  await f.rt.snapshots.refresh();
  const scope = reorgScope(f.rt.snapshots.graph.beads, 'ws');
  const { ok, errors, plan } = validatePlan(scope, raw);
  assert.ok(ok, errors.join(' '));
  return { plan, fingerprint: scopeFingerprint(scope) };
}

const split = {
  summary: 'By layer',
  clusters: [
    { id: 'ui', title: 'Interface', rationale: 'What people see', cells: ['a', 'c1', 'c2', 'c3'] },
    { title: 'Storage', rationale: 'Where data lives', cells: ['b', 'c4', 'c5', 'c6'] },
  ],
  ungrouped: [],
};

const args = (f, p) => ({ cell: f.doc().cells.cell, headId: 'ws', plan: p.plan, fingerprint: p.fingerprint, label: 'A' });

test('applying moves, renames, creates and closes, preserving ids, claims and evidence', async () => {
  const f = fixture();
  const p = await proposal(f, split);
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
  assert.match(g.old.closeReason, /^superseded: Reorganised into ws/);
  assert.equal(g.deep.status, 'closed');
  assert.equal(g.done.parentId, 'old');
  assert.equal(g.done.status, 'closed');
  assert.equal(f.live.c3.assignee, before.assignee);
  assert.equal(f.live.c3.status, 'in_progress');
  assert.deepEqual(f.live.c3.metadata, before.metadata);
  assert.equal(g.c2.pickup.automatic, true);
  assert.equal(f.doc().beadLayout.cell.c3, undefined);
  assert.deepEqual(f.doc().beadLayout.cell.ws, { q: 0, r: 0 });
  assert.deepEqual(f.doc().threads.cell, { thr_1: { id: 'thr_1', beadId: 'c1' } });
  const op = f.doc().operations[out.op_id];
  assert.equal(op.kind, 'reorganise');
  assert.equal(op.state, 'applied');
  assert.deepEqual(f.calls, ['createMany', 'restructure']);
  const toWorker = f.delivered.find((d) => d.id === 'worker-1');
  assert.match(toWorker.message, /c3 "c3" is now in ui "Interface"/);
  const toQueen = f.delivered.find((d) => d.id === 'queen');
  assert.match(toQueen.message, /reorganised the ws "Head" cluster/);
  assert.match(toQueen.message, /closed "Old", "Deep"|closed "Deep", "Old"/);
});

test('a proposal made before the work changed is refused and changes nothing', async () => {
  const f = fixture();
  const p = await proposal(f, split);
  f.live.c7 = { ...structuredClone(f.live.c6), id: 'c7', dependencies: [{ issue_id: 'c7', depends_on_id: 'ws', type: 'parent-child' }] };
  await f.rt.snapshots.refresh();
  const snapshot = structuredClone(f.live);
  await assert.rejects(applyReorganisation(f.rt, f.host, args(f, p)), (err) => err.code === 'stale' && err.message === STALE_PLAN);
  assert.deepEqual(f.live, snapshot);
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

test('flattening a small cluster dissolves its sub-clusters into it', async () => {
  const f = fixture();
  for (const id of ['c3', 'c4', 'c5', 'c6']) delete f.live[id];
  const p = await proposal(f, { summary: 'Too small to split', clusters: [], ungrouped: ['a', 'b', 'c1', 'c2'] });
  const out = await applyReorganisation(f.rt, f.host, args(f, p));
  const g = f.graph().beads;
  for (const id of ['a', 'b', 'c1', 'c2']) assert.equal(g[id].parentId, 'ws');
  for (const id of ['ui', 'old', 'deep']) assert.equal(g[id].status, 'closed');
  assert.deepEqual(out.created, {});
  assert.deepEqual(f.calls, ['restructure']);
});
