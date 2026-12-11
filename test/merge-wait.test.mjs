import test from 'node:test';
import assert from 'node:assert/strict';
import { pickupFixture } from './helpers/pickup.mjs';
import { updateBeadTool, releaseBeadTool } from './helpers/tools.mjs';

const PR = 'https://github.com/example/repo/pull/7';
const HEAD = 'a'.repeat(40);

function fixture({ approved = true } = {}) {
  const f = pickupFixture();
  f.board.set('builder', { sessionId: 'builder', taskId: 'task', status: 'working' });
  f.live.a.assignee = 'aw:builder';
  f.live.a.status = 'in_progress';
  f.rt.beads.release = async (id, who, { status, onStep }) => {
    f.live[id].assignee = null;
    f.live[id].status = status;
    f.bump(id);
    onStep?.({ state: 'done' });
  };
  f.rt.metadata.mutate(d => {
    d.bindings.cell = [{ id: 'bind-1', sessionId: 'builder', beadId: 'a', role: 'worker', active: true, at: 1 }];
    d.requests = {};
    d.reviews.r1 = { id: 'r1', cellId: 'cell', workBeadId: 'a', state: approved ? 'approved' : 'changes_requested', commit: HEAD, createdAt: 1, verdict: { value: approved ? 'approved' : 'changes_requested', at: 2 } };
    d.prLabels = { [PR]: { url: PR, state: 'OPEN', headSha: HEAD, associations: [{ cellId: 'cell', beadId: 'a', kind: 'session-link' }] } };
  });
  const call = (tool, caller, args) => tool.handler({ host: f.host, caller }, args);
  const toQueen = () => f.delivered.filter(m => m.id === 'queen' && /Merge-wait handoff/.test(m.message));
  return { ...f, call, toQueen };
}

const handoff = { kind: 'merge-wait', label: 'Waiting for merge', url: PR };

test('a builder handing off at merge-wait wakes the queen with the PR and head to ask the human about', async () => {
  const f = fixture();
  await f.call(updateBeadTool, 'builder', { bead_id: 'a', add_evidence: [handoff], waiting_for: 'Merge approval' });
  assert.equal(f.toQueen().length, 0, 'no handoff while the builder still holds the claim');
  const released = await f.call(releaseBeadTool, 'builder', { bead_id: 'a', status: 'open', reason: 'merge-wait handoff' });
  assert.equal(released.isError, undefined);
  const [notice] = f.toQueen();
  assert.ok(notice, 'queen was woken');
  assert.match(notice.message, /Handoff received: ask the human to merge/);
  assert.ok(notice.message.includes(PR));
  assert.ok(notice.message.includes(HEAD));
  assert.match(notice.message, /hive_request_input/);
  assert.equal(f.doc().cells.cell.mergeWaitNotices.a.state, 'delivered');
});

test('the handoff notice is sent once per merge-wait entry', async () => {
  const f = fixture();
  await f.call(updateBeadTool, 'builder', { bead_id: 'a', add_evidence: [handoff] });
  await f.call(releaseBeadTool, 'builder', { bead_id: 'a', status: 'open' });
  await f.call(updateBeadTool, 'builder', { bead_id: 'a', summary: 'Waiting for the human to merge' });
  await f.call(updateBeadTool, 'queen', { bead_id: 'a', add_evidence: [{ kind: 'note', label: 'Checked' }] });
  assert.equal(f.toQueen().length, 1);
  await f.call(updateBeadTool, 'builder', { bead_id: 'a', add_evidence: [{ ...handoff, label: 'Waiting for merge again' }] });
  assert.equal(f.toQueen().length, 2, 'a new merge-wait entry on an unclaimed cell is a new handoff');
});

test('merge-wait evidence recorded after release also wakes the queen', async () => {
  const f = fixture();
  await f.call(releaseBeadTool, 'builder', { bead_id: 'a', status: 'open' });
  assert.equal(f.toQueen().length, 0, 'a plain release is not a merge-wait handoff');
  await f.call(updateBeadTool, 'builder', { bead_id: 'a', add_evidence: [handoff] });
  assert.equal(f.toQueen().length, 1);
});

test('the queen recording its own merge-wait is not echoed back to it', async () => {
  const f = fixture();
  f.live.a.assignee = null; f.live.a.status = 'open';
  await f.rt.snapshots.refresh();
  await f.call(updateBeadTool, 'queen', { bead_id: 'a', add_evidence: [handoff] });
  assert.equal(f.toQueen().length, 0);
});

test('a merge-wait handoff without an approval tells the queen not to ask for a merge yet', async () => {
  const f = fixture({ approved: false });
  await f.call(updateBeadTool, 'builder', { bead_id: 'a', add_evidence: [handoff] });
  await f.call(releaseBeadTool, 'builder', { bead_id: 'a', status: 'open' });
  const [notice] = f.toQueen();
  assert.match(notice.message, /not approved, so do not ask to merge yet/);
});

test('a failed queen delivery never fails the handoff', async () => {
  const f = fixture();
  f.host.deliver = async () => { throw new Error('offline'); };
  await f.call(updateBeadTool, 'builder', { bead_id: 'a', add_evidence: [handoff] });
  const released = await f.call(releaseBeadTool, 'builder', { bead_id: 'a', status: 'open' });
  assert.equal(released.isError, undefined);
  assert.equal(f.live.a.assignee, null);
});

test('concurrent handoff hooks deliver the notice once', async () => {
  const f = fixture();
  await f.call(updateBeadTool, 'builder', { bead_id: 'a', add_evidence: [handoff] });
  f.live.a.assignee = null; f.live.a.status = 'open';
  const { notifyMergeWaitHandoff } = await import('../server/merge-wait.js');
  const actor = { sessionId: 'builder', role: 'worker', cell: f.doc().cells.cell };
  await Promise.all([notifyMergeWaitHandoff(f.rt, f.host, actor, 'a'), notifyMergeWaitHandoff(f.rt, f.host, actor, 'a')]);
  assert.equal(f.toQueen().length, 1);
});
