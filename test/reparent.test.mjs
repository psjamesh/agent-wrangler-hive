import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layoutCell } from '../public/cell-layout.js';
import { planReparent, reparentTarget, createDragPlanner } from '../public/cell-move.js';
import { key, neighbour } from '../public/hex-layout.js';

const p = (q, r) => ({ q, r });

function hive(spec, saved) {
  const beads = { root: { id: 'root', kind: 'goal', status: 'open' } };
  const kids = new Map();
  for (const [id, parentId, kind = 'work', extra = {}] of spec) {
    const b = { id, parentId, kind, status: 'open', title: id.toUpperCase(), ...extra };
    beads[id] = b;
    if (!kids.has(parentId)) kids.set(parentId, []);
    kids.get(parentId).push(b);
  }
  const layout = layoutCell({ kids, rootId: 'root', saved });
  return { beads, kids, saved, layout, args: (id, target, extra = {}) => ({ layout, kids, beads, rootId: 'root', saved, id, target, ...extra }) };
}

const twoClusters = (extra = {}) => hive([
  ['a', 'root', 'workstream'], ['x', 'a', 'work', extra.x], ['y', 'a'],
  ['n', 'a', 'workstream'], ['z', 'n'],
  ['b', 'root', 'workstream', extra.b], ['w', 'b'],
], { a: p(0, 0), x: p(1, 0), y: p(2, 0), n: p(0, 1), z: p(1, 1), b: p(6, 0), w: p(7, 0) });

const adjacent = (h, spot, region) => h.layout.order.some((o) => h.layout.parentHead[o] === region && [0, 1, 2, 3, 4, 5].some((d) => key(neighbour(h.layout.positions[o], d)) === key(spot)));

test('dropping a cell on a sub-cluster in the same cluster moves it there without confirmation', () => {
  const h = twoClusters();
  const plan = planReparent(h.args('y', p(1, 1)));
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.destId, 'n');
  assert.equal(plan.cross, false);
  assert.equal(plan.topId, 'a');
  const spot = plan.moves.y;
  assert.ok(adjacent(h, spot, 'n'), 'lands beside the destination');
  assert.ok(!h.layout.order.some((o) => o !== 'y' && key(h.layout.positions[o]) === key(spot)), 'lands on a free hex');
  const after = new Map([...h.kids].map(([k, v]) => [k, v.filter((c) => c.id !== 'y')]));
  after.get('n').push({ ...h.beads.y, parentId: 'n' });
  const next = layoutCell({ kids: after, rootId: 'root', saved: { ...h.saved, ...plan.positions } });
  for (const o of h.layout.order) if (o !== 'y') assert.deepEqual(next.positions[o], h.layout.positions[o], `${o} stays put`);
  assert.deepEqual(next.positions.y, spot);
  assert.equal(next.parentHead.y, 'n');
});

test('dropping on a sub-cluster heading or back on the parent cluster both reparent', () => {
  const h = twoClusters();
  assert.equal(planReparent(h.args('y', p(0, 1))).destId, 'n');
  assert.equal(planReparent(h.args('z', p(2, 0))).destId, 'a');
});

test('dropping on another top-level cluster needs confirmation and names it', () => {
  const h = twoClusters();
  const plan = planReparent(h.args('y', p(7, 0)));
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.cross, true);
  assert.equal(plan.destId, 'b');
  assert.equal(plan.topId, 'b');
  assert.ok(adjacent(h, plan.moves.y, 'b'));
  assert.equal(planReparent(h.args('z', p(6, 0))).cross, true);
});

test('a drop on a free hex or on a cell of its own cluster is an ordinary rearrangement', () => {
  const h = twoClusters();
  assert.equal(reparentTarget({ layout: h.layout, beads: h.beads, id: 'y', target: p(3, 0) }), null);
  assert.equal(reparentTarget({ layout: h.layout, beads: h.beads, id: 'y', target: p(1, 0) }), null);
  assert.equal(reparentTarget({ layout: h.layout, beads: h.beads, id: 'y', target: p(0, 0) }), null);
});

test('cluster headings keep the group drag', () => {
  const h = twoClusters();
  assert.equal(planReparent(h.args('n', p(7, 0))), null);
  const planner = createDragPlanner({ ...h.args('n'), aspect: undefined }, { budgetMs: Infinity });
  assert.equal(typeof planner(p(5, 5)).ok, 'boolean');
});

test('a held cell moves; a closed cluster and a cell leaving a split behind are refused', () => {
  const held = twoClusters({ x: { assignee: 'aw:worker' } });
  assert.equal(planReparent(held.args('y', p(7, 0))).ok, true);
  held.beads.y.assignee = 'aw:worker';
  assert.equal(planReparent(held.args('y', p(7, 0))).destId, 'b');
  const closed = twoClusters({ b: { status: 'closed' } });
  assert.match(planReparent(closed.args('y', p(7, 0))).reason, /closed/);
  const line = twoClusters();
  assert.match(planReparent(line.args('x', p(7, 0))).reason, /split its cluster/);
});

test('a cell a child cluster hangs on stays put with a reason', () => {
  const h = hive([['a', 'root', 'workstream'], ['x', 'a'], ['n', 'a', 'workstream'], ['z', 'n'], ['b', 'root', 'workstream'], ['w', 'b']],
    { a: p(0, 0), x: p(1, 0), n: p(2, 0), z: p(3, 0), b: p(6, 0), w: p(7, 0) });
  assert.match(planReparent(h.args('x', p(7, 0))).reason, /detach a child cluster/);
});

test('the preview finds the same landing without planning the save', () => {
  const h = twoClusters();
  const quick = planReparent(h.args('y', p(7, 0), { full: false }));
  const full = planReparent(h.args('y', p(7, 0)));
  assert.deepEqual(quick.moves, full.moves);
  assert.equal(quick.positions, undefined);
});

import { pickupFixture } from './helpers/pickup.mjs';
import { configHandlers } from '../server/handlers.js';
import { layoutBase } from '../public/layout-base.js';
import { slimBead } from '../server/bead-detail.js';

function serverFixture() {
  const f = pickupFixture();
  const raw = (id, parent, kind) => ({ ...structuredClone(f.live.a), id, title: id.toUpperCase(), metadata: { hive_kind: kind }, ...(kind === 'workstream' ? { issue_type: 'epic' } : {}), dependencies: [{ issue_id: id, depends_on_id: parent, type: 'parent-child' }] });
  f.live.other = raw('other', 'root', 'workstream');
  f.live.sub = raw('sub', 'ws', 'workstream');
  f.live.o1 = raw('o1', 'other', 'work');
  const update = f.rt.beads.update;
  f.writes = [];
  f.rt.beads.update = async (id, patch, who, check) => {
    f.writes.push({ id, patch, who });
    const out = await update(id, patch, who, check);
    if (patch.parentId) f.live[id].dependencies = [{ issue_id: id, depends_on_id: patch.parentId, type: 'parent-child' }];
    return out;
  };
  f.rt.snapshots.graph = f.graph();
  f.doc().beadLayout = { cell: {} };
  f.doc().arrangeAspect = {};
  f.doc().archived = {};
  f.base = () => layoutBase({ beads: f.rt.snapshots.graph.beads, rootId: 'root', saved: f.doc().beadLayout.cell, aspect: null, hidden: [] });
  f.send = async (values) => {
    let reply;
    await configHandlers.find((h) => h.type === 'hive-bead-reparent').handler({ cellId: 'cell', beadId: 'a', expectedUpdatedAt: f.live.a.updated_at, base: f.base(), ...values }, f.host, (r) => { reply = r; });
    return reply;
  };
  return f;
}

test('the human moves a cell into another cluster through the recorded update and the queen is told', async () => {
  const f = serverFixture();
  const reply = await f.send({ parentId: 'other', positions: { a: { q: 4, r: 0 } } });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.moved, true);
  assert.equal(reply.warning, undefined);
  assert.equal(f.rt.snapshots.graph.beads.a.parentId, 'other');
  assert.deepEqual(f.doc().beadLayout.cell.a, { q: 4, r: 0 });
  const ops = Object.values(f.doc().operations).filter((o) => o.kind === 'update-bead');
  assert.deepEqual(ops.map((o) => [o.actor, o.state, o.intent.fields]), [['aw:human', 'applied', ['parentId']]]);
  assert.equal(f.writes[0].who, 'aw:human');
  assert.equal(f.delivered.length, 1);
  assert.equal(f.delivered[0].id, 'queen');
  assert.match(f.delivered[0].message, /^\[Hive\] The human moved a "a" on the map from ws "ws" to other "OTHER", in another cluster\. No action needed/);
});

test('a move into a sub-cluster of the same cluster is not called a cluster change', async () => {
  const f = serverFixture();
  const reply = await f.send({ parentId: 'sub', positions: {} });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(f.rt.snapshots.graph.beads.a.parentId, 'sub');
  assert.doesNotMatch(f.delivered[0].message, /another cluster/);
});

test('a stale, closed-destination or non-cluster move is refused and nothing changes', async () => {
  for (const [setup, values, pattern] of [
    [() => {}, { expectedUpdatedAt: 'v0' }, /changed while you were moving it/],
    [() => {}, { base: 'old' }, /hive changed/],
    [(f) => { f.live.other.status = 'closed'; }, {}, /closed/],
    [() => {}, { parentId: 'o1' }, /only into a cluster/],
    [() => {}, { beadId: 'sub', parentId: 'other' }, /Only single cells/],
    [(f) => { f.doc().cells.cell.enabled = false; }, {}, /off/],
  ]) {
    const f = serverFixture();
    setup(f);
    f.rt.snapshots.graph = f.graph();
    const reply = await f.send({ parentId: 'other', positions: {}, ...values });
    assert.equal(reply.ok, false, String(pattern));
    assert.match(reply.error, pattern);
    assert.equal(f.rt.snapshots.graph.beads.a.parentId, 'ws');
    assert.equal(f.delivered.length, 0);
  }
});

test('a cell placed where it no longer fits is moved anyway and placed automatically', async () => {
  const f = serverFixture();
  f.doc().beadLayout.cell = { b: { q: 4, r: 0 } };
  const reply = await f.send({ parentId: 'other', positions: { a: { q: 4, r: 0 } } });
  assert.equal(reply.ok, true, reply.error);
  assert.match(reply.warning, /placed it beside its new cluster/);
  assert.equal(f.rt.snapshots.graph.beads.a.parentId, 'other');
  assert.equal(f.doc().beadLayout.cell.a, undefined);
});

const during = (f, change) => {
  const update = f.rt.beads.update;
  f.rt.beads.update = async (...args) => { change(); return update(...args); };
};

test('an arrangement saved while the cell moves is kept and the moved cell is placed automatically', async () => {
  const f = serverFixture();
  f.doc().beadLayout.cell = { a: { q: 1, r: 0 }, b: { q: 2, r: 0 } };
  during(f, () => f.rt.metadata.mutate((d) => { d.beadLayout.cell.b = { q: 20, r: 20 }; }));
  const reply = await f.send({ parentId: 'other', positions: { a: { q: 4, r: 0 }, b: { q: 2, r: 0 } } });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(f.rt.snapshots.graph.beads.a.parentId, 'other');
  assert.match(reply.warning, /placed it beside its new cluster/);
  assert.deepEqual(f.doc().beadLayout.cell.b, { q: 20, r: 20 });
  assert.equal(f.doc().beadLayout.cell.a, undefined);
});

test('a destination closed or turned into ordinary work during the move is refused at the write', async () => {
  for (const [dest, change, pattern] of [
    ['other', (f) => { f.live.other.status = 'closed'; f.bump('other'); }, /closed/],
    ['sub', (f) => { f.live.sub.metadata.hive_kind = 'work'; delete f.live.sub.issue_type; f.bump('sub'); }, /only into a cluster/],
  ]) {
    const f = serverFixture();
    during(f, () => change(f));
    const reply = await f.send({ parentId: dest, positions: {} });
    assert.equal(reply.ok, false, dest);
    assert.match(reply.error, pattern);
    assert.equal(f.live.a.dependencies[0].depends_on_id, 'ws');
    assert.equal(f.delivered.length, 0);
  }
});

test('a held cell moves and its holder and bound sessions are told, naming the new cluster', async () => {
  const f = serverFixture();
  f.live.a.assignee = 'aw:worker-1';
  f.live.other.metadata.hive_pickup = { workerProfile: f.profile };
  f.doc().bindings.cell = [{ sessionId: 'helper-1', beadId: 'a', role: 'helper', active: true }, { sessionId: 'old', beadId: 'a', role: 'review', active: false }, { sessionId: 'queen', beadId: 'a', role: 'worker', active: true }];
  f.rt.snapshots.graph = f.graph();
  const reply = await f.send({ parentId: 'other', positions: {} });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(f.rt.snapshots.graph.beads.a.parentId, 'other');
  assert.equal(f.rt.snapshots.graph.beads.a.assignee, 'aw:worker-1');
  assert.deepEqual(f.delivered.map((d) => d.id), ['worker-1', 'helper-1', 'queen']);
  assert.match(f.delivered[2].message, /in another cluster\. Workers launched on it from now on use that cluster's worker profile\. Its 2 sessions were told\./);
  for (const d of f.delivered.slice(0, 2)) assert.equal(d.message, '[Hive] The human moved your cell a "a" on the map to other "OTHER". Keep going; nothing changes for this session. Workers launched on it from now on use that cluster\'s worker profile.');
});

test('a move into a sub-cluster names its top-level cluster to the holder', async () => {
  const f = serverFixture();
  f.live.sub.dependencies = [{ issue_id: 'sub', depends_on_id: 'other', type: 'parent-child' }];
  f.live.a.assignee = 'aw:worker-1';
  f.rt.snapshots.graph = f.graph();
  const reply = await f.send({ parentId: 'sub', positions: {} });
  assert.equal(reply.ok, true, reply.error);
  assert.match(f.delivered.find((d) => d.id === 'worker-1').message, /to sub "SUB", in the other "OTHER" cluster\. Keep going/);
});

test('a cell about to start a worker is refused only when its worker profile would change', async () => {
  const armed = (f) => { f.live.a.metadata.hive_pickup = { armed: true, armToken: 'arm1' }; };
  const reserved = (f) => { f.doc().workerLaunches.l1 = { id: 'l1', beadId: 'a', cellId: 'cell', state: 'reserved' }; };
  for (const start of [armed, reserved]) {
    const f = serverFixture();
    start(f);
    f.live.other.metadata.hive_pickup = { workerProfile: f.profile };
    f.rt.snapshots.graph = f.graph();
    const reply = await f.send({ parentId: 'other', positions: {} });
    assert.equal(reply.ok, false);
    assert.match(reply.error, /about to start on this cell/);
    assert.equal(f.live.a.dependencies[0].depends_on_id, 'ws');
    const same = serverFixture();
    start(same);
    same.rt.snapshots.graph = same.graph();
    assert.equal((await same.send({ parentId: 'other', positions: {} })).ok, true);
  }
});

test('a launch reserved during the move is refused at the write', async () => {
  const f = serverFixture();
  f.live.other.metadata.hive_pickup = { workerProfile: f.profile };
  f.rt.snapshots.graph = f.graph();
  during(f, () => f.rt.metadata.mutate((d) => { d.workerLaunches.l1 = { id: 'l1', beadId: 'a', cellId: 'cell', state: 'binding' }; }));
  const reply = await f.send({ parentId: 'other', positions: {} });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /about to start on this cell/);
  assert.equal(f.live.a.dependencies[0].depends_on_id, 'ws');
});

test('a cell edited during the move is refused without agent instructions', async () => {
  const f = serverFixture();
  during(f, () => { f.live.a.title = 'Renamed'; f.bump('a'); });
  const reply = await f.send({ parentId: 'other', positions: {} });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /changed while you were moving it/);
  assert.doesNotMatch(reply.error, /hive_context/);
});

test('a cluster moved elsewhere during the move is refused before the cell moves', async () => {
  for (const [dest, moved, under] of [['sub', 'sub', 'other'], ['other', 'ws', 'other']]) {
    const f = serverFixture();
    during(f, () => { f.live[moved].dependencies = [{ issue_id: moved, depends_on_id: under, type: 'parent-child' }]; f.bump(moved); });
    const reply = await f.send({ parentId: dest, positions: {} });
    assert.equal(reply.ok, false, `${moved} under ${under}`);
    assert.match(reply.error, /clusters changed while you were moving/);
    assert.equal(f.live.a.dependencies[0].depends_on_id, 'ws');
    assert.equal(f.delivered.length, 0);
  }
});

test('the map learns which clusters and cells carry their own worker profile', () => {
  const f = serverFixture();
  f.live.other.metadata.hive_pickup = { workerProfile: f.profile };
  f.rt.snapshots.graph = f.graph();
  assert.equal(slimBead(f.rt, f.rt.snapshots.graph, 'other').hasWorkerProfile, true);
  assert.equal('hasWorkerProfile' in slimBead(f.rt, f.rt.snapshots.graph, 'ws'), false);
  assert.equal('profile' in (slimBead(f.rt, f.rt.snapshots.graph, 'other').pickup || {}), false);
});

test('a cell whose automatic worker already started moves; a pickup still waiting to retry is refused', async () => {
  for (const [retryPending, ok] of [[false, true], [true, false]]) {
    const f = serverFixture();
    f.live.a.assignee = 'aw:worker-1';
    f.live.a.status = 'in_progress';
    f.live.a.metadata.hive_pickup = { armed: true, armToken: 'arm1', cellId: 'cell' };
    f.live.other.metadata.hive_pickup = { workerProfile: f.profile };
    f.doc().workerLaunches.l1 = { id: 'l1', beadId: 'a', cellId: 'cell', armToken: 'arm1', state: 'launched' };
    f.doc().pickupAttempts = { arm1: { token: 'arm1', beadId: 'a', cellId: 'cell', launchId: 'l1', ...(retryPending ? { retryPending: true } : {}) } };
    f.rt.snapshots.graph = f.graph();
    const reply = await f.send({ parentId: 'other', positions: {} });
    assert.equal(reply.ok, ok, reply.error);
    assert.equal(f.live.a.dependencies[0].depends_on_id, ok ? 'other' : 'ws');
    if (!ok) assert.match(reply.error, /about to start on this cell/);
  }
});

test('a session that could not be told is logged and named to the queen', async () => {
  const f = serverFixture();
  const logged = [];
  f.rt.log = (line) => logged.push(line);
  f.live.a.assignee = 'aw:worker-1';
  f.doc().bindings.cell = [{ sessionId: 'helper-1', beadId: 'a', role: 'helper', active: true }];
  f.rt.snapshots.graph = f.graph();
  const deliver = f.host.deliver;
  f.host.deliver = async (id, message) => id === 'worker-1' ? { mode: 'error', error: 'Mail refused' } : deliver(id, message);
  const reply = await f.send({ parentId: 'other', positions: {} });
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(f.delivered.map((d) => d.id), ['helper-1', 'queen']);
  assert.match(f.delivered[1].message, /Telling worker-1 about the move failed or could not be confirmed; 1 of 2 sessions were told\. No action needed/);
  assert.ok(logged.some((line) => /telling worker-1 that a moved failed: Mail refused/.test(line)), logged.join('\n'));
  const solo = serverFixture();
  const soloLog = [];
  solo.rt.log = (line) => soloLog.push(line);
  solo.live.a.assignee = 'aw:worker-1';
  solo.rt.snapshots.graph = solo.graph();
  const soloDeliver = solo.host.deliver;
  solo.host.deliver = async (id, message) => id === 'worker-1' ? { outcome: 'unknown' } : soloDeliver(id, message);
  assert.equal((await solo.send({ parentId: 'other', positions: {} })).ok, true);
  assert.match(solo.delivered.at(-1).message, /another cluster\. Telling worker-1 about the move failed or could not be confirmed\. No action needed/);
  assert.ok(soloLog.some((line) => /telling worker-1 that a moved could not be confirmed/.test(line)), soloLog.join('\n'));
});

