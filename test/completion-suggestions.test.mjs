import test from 'node:test';
import assert from 'node:assert/strict';
import { pickupFixture } from './helpers/pickup.mjs';
import { finishBead } from '../server/ops.js';
import { awaitingQueen, deliveryText, deliver, settleCompletionSuggestions, withdrawMessage } from '../server/conversation.js';
import { queenResponseState } from '../server/projection.js';
import { missedInput } from '../server/missed-input.js';

const AT = 1000;

function fixture(beadId = 'a', extra = {}) {
  const f = pickupFixture();
  f.live.a.assignee = 'aw:queen'; f.live.a.status = 'in_progress';
  f.rt.snapshots.graph = f.graph();
  const suggestion = { id: 'msg_s', author: 'human', text: `Is ${beadId} (${beadId}) ready to close?`, beadId, threadId: 'thr_s', completionSuggestion: true, at: AT, delivery: { state: 'delivered', attempts: [] }, acknowledgedAt: null, response: { required: true, answers: [] }, ...extra };
  f.rt.metadata.mutate(d => {
    d.conversation = { cell: [suggestion] };
    d.threads = { cell: { thr_s: { id: 'thr_s', title: 'Close it', beadId, origin: 'new', titleBy: 'hive' } } };
    d.inbox = { cell: { rev: 0 } };
  });
  const message = () => f.doc().conversation.cell.find(m => m.id === 'msg_s');
  return { ...f, message };
}
const done = { outcome: 'done', evidence: [{ label: 'Acceptance verified' }], summary: 'Delivered' };

test('closing a suggested cell settles the suggestion without any queen message', async () => {
  const f = fixture();
  assert.equal(awaitingQueen(f.message()), true);
  assert.ok(queenResponseState(f.doc(), f.doc().cells.cell).pendingSince);
  await finishBead(f.rt, f.actor(), { bead_id: 'a', ...done });
  const m = f.message();
  assert.equal(awaitingQueen(m), false);
  assert.deepEqual(m.response.answers, []);
  assert.equal(m.response.closed.beadId, 'a');
  assert.equal(m.response.closed.outcome, 'done');
  assert.equal(m.response.closed.by, 'aw:queen');
  assert.equal(queenResponseState(f.doc(), f.doc().cells.cell).pendingSince, null);
  assert.equal(f.doc().conversation.cell.length, 1);
  assert.equal(f.doc().inbox.cell.rev, 1);
  assert.equal(f.delivered.length, 0);
});

test('closing a cluster settles a suggestion to close it', async () => {
  const f = fixture('ws');
  f.live.a.status = 'closed'; f.live.a.assignee = null; f.live.b.status = 'closed';
  f.rt.snapshots.graph = f.graph();
  f.rt.beads.finishFenced = async (id, fields, who, check, written) => {
    check({ issues: Object.values(f.live), errors: [] });
    written(0);
    f.live[id].status = 'closed'; written(1);
  };
  await finishBead(f.rt, f.actor(), { bead_id: 'ws', ...done });
  assert.equal(awaitingQueen(f.message()), false);
  assert.equal(f.message().response.closed.beadId, 'ws');
});

test('a refused close leaves the suggestion waiting for the queen', async () => {
  const f = fixture();
  f.rt.beads.close = async () => { throw new Error('Close refused'); };
  await assert.rejects(finishBead(f.rt, f.actor(), { bead_id: 'a', ...done }), /refused/i);
  assert.equal(awaitingQueen(f.message()), true);
  assert.equal(f.message().response.closed, undefined);
});

test('closing another cell leaves the suggestion waiting', async () => {
  const f = fixture('b');
  await finishBead(f.rt, f.actor(), { bead_id: 'a', ...done });
  assert.equal(awaitingQueen(f.message()), true);
});

test('a suggestion the queen disagreed with keeps its answer when the human closes anyway', async () => {
  const answer = { messageId: 'msg_request', sessionId: 'queen', at: AT + 1 };
  const f = fixture('a', { response: { required: true, answers: [answer] } });
  const before = structuredClone(f.message());
  await finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'dropped', evidence: [{ kind: 'decision', label: 'Human chose close anyway' }], summary: 'Closed anyway' });
  assert.deepEqual(f.message(), before);
  assert.equal(f.doc().inbox.cell.rev, 0);
});

test('a settled suggestion is not resent, withdrawn or reported as missed', async () => {
  const f = fixture('a', { delivery: { state: 'failed', attempts: [{ at: AT, sessionId: 'queen' }] } });
  assert.equal(missedInput(f.doc(), f.doc().cells.cell).length, 1);
  assert.deepEqual(settleCompletionSuggestions(f.rt, 'cell', ['a'], { outcome: 'done', by: 'aw:queen' }), ['msg_s']);
  assert.deepEqual(settleCompletionSuggestions(f.rt, 'cell', ['a'], { outcome: 'done', by: 'aw:queen' }), []);
  assert.equal(missedInput(f.doc(), f.doc().cells.cell).length, 0);
  assert.equal(queenResponseState(f.doc(), f.doc().cells.cell).deliveryFailed, undefined);
  const out = await deliver(f.rt, f.host, { cellId: 'cell', messageId: 'msg_s' });
  assert.equal(out.state, 'closed');
  assert.equal(f.delivered.length, 0);
  assert.throws(() => withdrawMessage(f.rt, { cellId: 'cell', messageId: 'msg_s' }), /closed/);
  assert.equal(f.message().response.withdrawn, undefined);
});

test('the queen is told to close silently when it agrees', () => {
  const cell = { id: 'cell', queenSessionId: 'queen' };
  const message = { id: 'msg_s', beadId: 'a', text: 'Is A (a) ready to close?', completionSuggestion: true };
  const text = deliveryText({ cell, taskName: 'Task', message, bead: { title: 'A' } });
  assert.match(text, /Is A \(a\) ready to close\?/);
  assert.match(text, /hive_finish_bead/);
  assert.match(text, /do not reply/);
  assert.match(text, /hive_request_input/);
  assert.doesNotMatch(deliveryText({ cell, taskName: 'Task', message: { ...message, completionSuggestion: undefined } }), /hive_finish_bead/);
});

test('a closed-settled suggestion is no longer an unanswered topic or drift', async () => {
  const { candidateTopics } = await import('../server/destinations.js');
  const { driftFlags } = await import('../server/thread-drift.js');
  const f = fixture();
  f.rt.metadata.mutate(d => { d.threadDrift = { cell: [{ id: 'drift_1', kind: 'topic_beside_unanswered', at: AT, thread_id: 'thr_other', bead_id: 'a', pending: [{ message_id: 'msg_s', thread_id: 'thr_s' }] }] }; });
  const topic = () => candidateTopics(f.doc(), 'cell', { beads: f.rt.snapshots.graph.beads }).find(t => t.thread_id === 'thr_s');
  assert.deepEqual(topic().awaiting_reply, ['msg_s']);
  assert.equal(driftFlags(f.doc(), f.doc().cells.cell, AT + 1).length, 1);
  await finishBead(f.rt, f.actor(), { bead_id: 'a', ...done });
  assert.equal(topic().awaiting_reply, undefined);
  assert.equal(driftFlags(f.doc(), f.doc().cells.cell, AT + 1).length, 0);
});
