import test from 'node:test';
import assert from 'node:assert/strict';
import { pickupFixture } from './helpers/pickup.mjs';
import { bindSession, claimBead, createBeads, updateBead } from '../server/ops.js';
import { spawnWorker } from '../server/workers.js';
import { requestReview } from '../server/reviews.js';
import { layoutCell } from '../public/cell-layout.js';
import { activeKids } from '../public/archive-layout.js';
import { previewMove } from '../public/cell-move.js';

const CLUSTER = /ws is a cluster\. Clusters are folders/;
const refused = (pattern) => (err) => err.code === 'refused' && pattern.test(err.message);

async function fixture() {
  const f = pickupFixture();
  f.board.set('helper', { sessionId: 'helper', taskId: 'task', status: 'idle', agent: 'codex' });
  await f.rt.snapshots.refresh();
  return f;
}

test('a cluster cannot be claimed', async () => {
  const f = await fixture();
  await assert.rejects(claimBead(f.rt, f.actor(), { bead_id: 'ws' }), refused(CLUSTER));
  assert.equal(f.live.ws.assignee, undefined);
});

for (const role of ['worker', 'reviewer', 'investigator']) {
  test(`no ${role} launch runs against a cluster`, async () => {
    const f = await fixture();
    await assert.rejects(spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'ws', ...f.profile }, { role }), refused(CLUSTER));
    assert.deepEqual(f.spawned, []);
    assert.deepEqual(Object.keys(f.doc().workerLaunches), []);
  });
}

test('a review cannot be requested on a cluster, new or retained', async () => {
  const f = await fixture();
  await assert.rejects(requestReview(f.rt, f.host, f.actor(), { bead_id: 'ws', intent: 'review' }), refused(CLUSTER));
  await assert.rejects(requestReview(f.rt, f.host, f.actor(), { bead_id: 'ws', intent: 'review', commit: 'abc', reviewer_session_id: 'helper' }), refused(CLUSTER));
  assert.deepEqual(f.doc().reviews, {});
});

test('work, review and helper sessions cannot be bound to a cluster; coordinators can', async () => {
  const f = await fixture();
  for (const role of ['work', 'review', 'helper']) {
    await assert.rejects(bindSession(f.rt, f.host, f.actor(), { bead_id: 'ws', session_id: 'helper', role }), refused(CLUSTER));
  }
  assert.deepEqual(f.doc().bindings.cell || [], []);
  const out = await bindSession(f.rt, f.host, f.actor(), { bead_id: 'ws', session_id: 'helper', role: 'coordinator' });
  assert.equal(out.role, 'coordinator');
  await bindSession(f.rt, f.host, f.actor(), { bead_id: 'ws', session_id: 'helper', unbind: true });
});

test('the same guards still admit a work cell inside the cluster', async () => {
  const f = await fixture();
  const out = await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  assert.equal(out.bead_id, 'a');
});

test('new cells cannot be filed under a work cell, existing or in the same batch', async () => {
  const f = await fixture();
  f.rt.beads.createMany = async () => { throw new Error('must not write'); };
  const underWork = /must sit inside a cluster, not under work cell a "a"\. .*put it in a cluster/;
  await assert.rejects(createBeads(f.rt, f.actor(), { beads: [{ title: 'Child', parent: 'a' }] }), refused(underWork));
  await assert.rejects(createBeads(f.rt, f.actor(), { beads: [{ ref: 'w', title: 'Step', parent: 'ws' }, { title: 'Child', parent: 'w' }] }),
    refused(/New cell "Child" must sit inside a cluster, not under work cell "Step"/));
});

test('a cell cannot be moved under a work cell', async () => {
  const f = await fixture();
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'b', parent_id: 'a' }), refused(/Cell b must sit inside a cluster, not under work cell a/));
  assert.equal(f.graph().beads.b.parentId, 'ws');
});

const bead = (id, parentId, kind = 'work', createdAt = id) => ({ id, parentId, kind, status: 'open', createdAt });

test('only clusters head a region; a work cell with a child is an ordinary member of its cluster', () => {
  const beads = Object.fromEntries([
    bead('root', null, 'goal'), bead('wc', 'root', 'workstream', '1'), bead('yt', 'wc', 'work', '2'),
    bead('te', 'yt', 'work', '3'), bead('pp', 'wc', 'work', '4'), bead('sc', 'wc', 'workstream', '5'), bead('si', 'sc', 'work', '6'),
  ].map((b) => [b.id, b]));
  const kids = activeKids(beads);
  const layout = layoutCell({ kids, rootId: 'root' });
  assert.deepEqual(layout.groupHeads, ['wc', 'sc']);
  assert.equal(layout.parentHead.yt, 'wc');
  assert.equal(layout.parentHead.te, 'wc');
  assert.equal(layout.parentHead.si, 'sc');
  for (const id of ['wc', 'yt', 'te', 'pp', 'sc', 'si']) assert.ok(layout.positions[id], `${id} is placed`);
  const free = { q: layout.positions.yt.q + 9, r: layout.positions.yt.r };
  const moved = previewMove({ layout, kids, id: 'yt', target: free });
  assert.deepEqual(Object.keys(moved.moves), ['yt']);
  const swap = previewMove({ layout, kids, id: 'te', target: layout.positions.pp });
  assert.equal(swap.ok, true, swap.reason);
  assert.deepEqual(Object.keys(swap.moves).sort(), ['pp', 'te']);
});

const nestedCluster = (f, extra = {}) => { f.live.nested = { ...structuredClone(f.live.ws), id: 'nested', title: 'nested', dependencies: [{ issue_id: 'nested', depends_on_id: 'ws', type: 'parent-child' }], ...extra }; };

test('a claimed or bound work cell cannot become a cluster', async () => {
  const f = await fixture();
  await claimBead(f.rt, f.actor(), { bead_id: 'a' });
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', kind: 'workstream' }), refused(/a has a claim, worker, review or bound session/));
  assert.equal(f.graph().beads.a.kind, 'work');
  await bindSession(f.rt, f.host, f.actor(), { bead_id: 'b', session_id: 'helper', role: 'work' });
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'b', kind: 'workstream' }), refused(/b has a claim/));
});

test('a cluster that still holds cells cannot become a work cell', async () => {
  const f = await fixture();
  nestedCluster(f);
  f.live.a.dependencies[0].depends_on_id = 'nested';
  await f.rt.snapshots.refresh();
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'nested', kind: 'work' }), refused(/nested still holds cells/));
  f.live.a.dependencies[0].depends_on_id = 'ws';
  await f.rt.snapshots.refresh();
  await updateBead(f.rt, f.actor(), { bead_id: 'nested', kind: 'work' });
  assert.equal(f.graph().beads.nested.kind, 'work');
});

test('the write fence rechecks that the new parent is still a cluster', async () => {
  const f = await fixture();
  nestedCluster(f);
  await f.rt.snapshots.refresh();
  f.live.nested.metadata.hive_kind = 'work';
  f.live.nested.issue_type = 'task';
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'b', parent_id: 'nested' }), refused(/not under work cell nested/));
  assert.equal(f.graph().beads.b.parentId, 'ws');
  let wrote = false;
  f.rt.beads.createMany = async ({ nodes }, who, opId, check) => { check({ issues: structuredClone(Object.values(f.live)), errors: [] }); wrote = true; return { ids: Object.fromEntries(nodes.map(n => [n.key, `new-${n.key}`])) }; };
  await assert.rejects(createBeads(f.rt, f.actor(), { beads: [{ title: 'Child', parent: 'nested' }] }), refused(/not under work cell nested/));
  assert.equal(wrote, false);
});
