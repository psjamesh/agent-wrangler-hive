import { schema } from './helpers/host-schema.mjs';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { buildContext, contextTool, acknowledgeInputTool } from './helpers/tools.mjs';
import { buildGraph } from '../server/bead-model.js';
import { publish, pruneConversation } from '../server/conversation.js';
import { withdrawRequest } from '../server/requests.js';

const queen = '11111111-1111-4111-8111-111111111111';
const worker = '22222222-2222-4222-8222-222222222222';
const archived = '33333333-3333-4333-8333-333333333333';
const peer = '44444444-4444-4444-8444-444444444444';
const DAY = 24 * 60 * 60 * 1000;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-compact-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const raw = (id, parent, extra = {}) => ({ id, title: id, status: 'open', description: `Goal of ${id}`, acceptance_criteria: `Acceptance of ${id}`, dependencies: parent ? [{ issue_id: id, depends_on_id: parent, type: 'parent-child' }] : [], ...extra });
  const evidence = JSON.stringify(Array.from({ length: 5 }, (_, i) => ({ label: `Evidence ${i}`, detail: 'Long detail. '.repeat(40) })));
  const issues = [raw('root'), raw('cluster', 'root', { issue_type: 'epic' }), raw('work', 'cluster', { assignee: `aw:${worker}`, status: 'in_progress', notes: 'Current summary', metadata: { hive_evidence: evidence } })];
  for (let i = 0; i < 30; i++) issues.push(raw(`done-${i}`, 'cluster', { status: 'closed', closed_at: new Date(i * 1000).toISOString(), metadata: { hive_evidence: evidence } }));
  issues.push(raw('stale', 'cluster', { assignee: `aw:${archived}`, status: 'in_progress' }));
  const cell = { id: 'cell', taskId: 'task', rootBeadId: 'root', enabled: true, queenSessionId: queen, queenGeneration: 1, blockedMigrations: { work: { at: 5 } } };
  const doc = { cells: { cell }, bindings: { cell: [{ active: true, sessionId: worker, beadId: 'work', role: 'worker' }] }, operations: {}, workerLaunches: {}, launches: {}, reviews: {}, requests: {}, conversation: { cell: [] }, threads: { cell: {} }, inbox: {}, prLabels: {}, ciWaits: {}, closeouts: {} };
  const board = [queen, worker, peer].map(sessionId => ({ sessionId, taskId: 'task', status: 'working' })).concat([{ sessionId: archived, taskId: 'task', archived: true }]);
  const rt = { paths: { root: dir }, metadata: { read: () => doc, mutate: fn => fn(doc), cell: () => cell, cells: () => [cell], cellForTask: () => cell }, snapshots: { graph: buildGraph(issues), refresh: async () => {}, current: { loadedAt: 1, error: null } }, beads: { status: { state: 'ready' } }, pendingParticipants: new Map(), log() {}, changed() {} };
  const host = { schema, stores: { hive: rt }, tasks: { get: () => ({ name: 'Fixture' }), forSession: id => ({ taskId: board.find(s => s.sessionId === id)?.taskId }) }, sessions: { get: id => board.find(s => s.sessionId === id), forTask: () => board } };
  rt.host = host;
  const threadId = 'thr_000000000001';
  doc.threads.cell[threadId] = { id: threadId, cellId: 'cell', title: 'Main topic', beadId: 'work', count: 0, createdAt: 1, lastAt: 1 };
  const message = (extra) => {
    const t = doc.threads.cell[threadId];
    t.count++;
    const m = { id: `msg_${String(t.count).padStart(12, '0')}`, cellId: 'cell', threadId, at: Date.now() - DAY + t.count * 1000, n: t.count, text: `Message ${t.count}`, author: 'session', sessionId: queen, role: 'queen', ...extra };
    doc.conversation.cell.push(m);
    t.lastAt = m.at; t.lastMessageId = m.id;
    return m;
  };
  const request = (id, extra) => {
    const m = message({ requestId: id, sessionId: extra.requesterSessionId || worker, role: extra.requesterSessionId === queen ? 'queen' : 'worker' });
    doc.requests[id] = { id, cellId: 'cell', beadId: 'work', threadId, messageId: m.id, title: `Request ${id}`, body: `Body of ${id} `.repeat(30), kind: 'question', options: [], state: 'open', audience: 'queen', queenSessionId: queen, queenGeneration: 1, requesterSessionId: worker, revision: 1, routeRevision: 1, contentRevision: 1, createdAt: m.at, updatedAt: m.at, answer: null, queenNotification: { state: 'delivered', attempts: [{ id: 'attempt_1', at: m.at, sessionId: queen }] }, delivery: null, ...extra };
    return doc.requests[id];
  };
  return { rt, host, doc, cell, message, request, threadId };
}
const asQueen = f => ({ sessionId: queen, cell: f.cell, role: 'queen' });
const compact = (f, args = {}) => buildContext(f.rt, f.host, asQueen(f), { detail: 'compact', ...args });
const full = (f, args = {}) => buildContext(f.rt, f.host, asQueen(f), args);

test('hive_context defaults to the compact view; detail full and include_closed keep their old shape', async t => {
  const f = fixture(t);
  const out = await contextTool.handler({ host: f.host, caller: queen }, {});
  const ctx = out.structuredContent;
  assert.equal(ctx.detail, 'compact');
  assert.match(ctx.note, /hive_read_request/);
  assert.equal(ctx.closed_beads, undefined);
  assert.equal(ctx.closed_count, 30);
  assert.equal(ctx.queen_launches, undefined);
  const work = ctx.beads.find(b => b.bead_id === 'work');
  assert.equal(work.summary, 'Current summary');
  assert.equal(work.goal, 'Goal of work');
  assert.equal(work.acceptance, 'Acceptance of work');
  assert.equal(ctx.beads.find(b => b.bead_id === 'cluster').goal, 'Goal of cluster');
  assert.equal(work.evidence, undefined);
  assert.equal(work.evidence_count, 5);

  const withClosed = (await contextTool.handler({ host: f.host, caller: queen }, { include_closed: true })).structuredContent;
  assert.equal(withClosed.closed_beads.length, 30);
  const old = (await contextTool.handler({ host: f.host, caller: queen }, { detail: 'full' })).structuredContent;
  assert.equal(old.detail, undefined);
  assert.equal(old.closed_beads.length, 20);
  assert.ok(Array.isArray(old.queen_launches));
  assert.equal(old.beads.find(b => b.bead_id === 'work').goal, 'Goal of work');
  assert.ok(JSON.stringify(ctx).length < JSON.stringify(old).length / 2);
});

test('compact view lists the 10 most recently closed cells as short rows', async t => {
  const f = fixture(t);
  const ctx = await compact(f);
  assert.deepEqual(ctx.recently_closed.map(r => r.bead_id), Array.from({ length: 10 }, (_, i) => `done-${29 - i}`));
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(ctx.recently_closed[0]))).sort(), ['bead_id', 'closed_at', 'parent_id', 'title']);
  assert.equal(ctx.recently_closed[0].parent_id, 'cluster');
  assert.equal(ctx.recently_closed[0].closed_at, new Date(29000).toISOString());

  const g = fixture(t);
  const late = g.rt.snapshots.graph.beads['done-0'];
  Object.assign(late, { closedAt: new Date(99000).toISOString(), outcome: 'done', closeReason: `done: Merged PR #7\nSecond line` });
  Object.assign(g.rt.snapshots.graph.beads['done-1'], { closedAt: new Date(98000).toISOString(), outcome: 'dropped', closeReason: `dropped: ${'x'.repeat(400)}` });
  const rows = (await compact(g)).recently_closed;
  assert.deepEqual(rows[0], { bead_id: 'done-0', title: 'done-0', parent_id: 'cluster', closed_at: new Date(99000).toISOString(), outcome: 'done', reason: 'Merged PR #7' });
  assert.equal(rows[1].outcome, 'dropped');
  assert.equal(rows[1].reason.length, 160);
  assert.ok(rows[1].reason.endsWith('…'));

  assert.equal((await full(f)).recently_closed, undefined);
  assert.equal((await compact(f, { include_closed: true })).closed_beads.length, 30);
});

test('a closed cell without closedAt keeps its legacy place in closed_beads and sorts by updatedAt in recently_closed', async t => {
  const f = fixture(t);
  Object.assign(f.rt.snapshots.graph.beads['done-0'], { closedAt: null, updatedAt: new Date(500).toISOString() });
  const legacy = ['done-0', ...Array.from({ length: 29 }, (_, i) => `done-${29 - i}`)];
  assert.deepEqual((await full(f)).closed_beads.map(b => b.bead_id), legacy.slice(0, 20));
  assert.deepEqual((await compact(f, { include_closed: true })).closed_beads.map(b => b.bead_id), legacy);
  const rows = (await compact(f)).recently_closed;
  assert.deepEqual(rows.map(r => r.bead_id), legacy.slice(1, 11));

  Object.assign(f.rt.snapshots.graph.beads['done-0'], { updatedAt: new Date(99000).toISOString() });
  const top = (await compact(f)).recently_closed[0];
  assert.equal(top.bead_id, 'done-0');
  assert.equal(top.closed_at, undefined);
});

test('compact view drops merged and closed PRs and keeps a compact review on open cells', async t => {
  const f = fixture(t);
  const pr = (n, state, beadId) => ({ url: `https://github.com/example/repo/pull/${n}`, number: n, state, headSha: 'a'.repeat(40), associations: [{ cellId: 'cell', beadId }] });
  f.doc.prLabels = { a: pr(1, 'OPEN', 'work'), b: pr(2, 'MERGED', 'done-1'), c: pr(3, 'CLOSED', 'work'), d: pr(4, undefined, 'work') };
  f.doc.reviews.r = { id: 'r', cellId: 'cell', workBeadId: 'work', state: 'approved', commit: 'b'.repeat(40), summary: 'Long review prose. '.repeat(100), history: [{ summary: 'Old round. '.repeat(100) }], verdict: { value: 'approved', by: 'reviewer', at: 3, summary: 'Verdict prose. '.repeat(100) } };
  const ctx = await compact(f);
  assert.deepEqual(ctx.pull_requests.map(p => p.number), [1, 4]);
  assert.equal(ctx.pull_requests_omitted, 2);
  const review = ctx.beads.find(b => b.bead_id === 'work').review;
  assert.deepEqual(review.verdict, { value: 'approved', by: 'reviewer', at: 3 });
  assert.equal(review.commit, 'b'.repeat(40));
  assert.doesNotMatch(JSON.stringify(review), /prose|Old round/);
  assert.equal((await full(f)).pull_requests.length, 4);
});

test('compact view never hides pending human input, watchdog items or unsettled writes', async t => {
  const f = fixture(t);
  const old = f.message({ author: 'human', sessionId: null, role: undefined, text: 'Old question still waiting', response: { required: true, answers: [] } });
  for (let i = 0; i < 30; i++) f.message({});
  f.message({ author: 'human', sessionId: null, role: undefined, text: 'Undelivered human note', delivery: { state: 'uncertain', attempts: [{ at: 1 }] } });
  f.request('hreq_000000000001', {});
  f.request('hreq_000000000002', { requesterSessionId: queen, audience: 'human', state: 'answered', answer: { author: 'human', sessionId: null, text: 'Human answer', at: Date.now() - 2 * DAY }, delivery: { state: 'uncertain', error: 'Interrupted delivery', attempts: [{ id: 'attempt_2', at: 2, sessionId: queen }] } });
  f.request('hreq_000000000003', { audience: 'human', forwarded: { by: queen, at: 2, contentRevision: 1 } });
  f.request('hreq_000000000004', { state: 'answered', answer: { author: 'queen', sessionId: queen, text: 'Settled', at: Date.now() - 3 * DAY }, delivery: { state: 'delivered', attempts: [{ id: 'a', at: 1, sessionId: worker }] } });
  f.doc.operations.op = { id: 'op', cellId: 'cell', kind: 'finish', state: 'uncertain', summary: 'Finish uncertain', beadIds: ['work'], updatedAt: 1 };
  f.doc.workerLaunches.l = { id: 'l', cellId: 'cell', beadId: 'work', state: 'uncertain' };
  f.doc.ciWaits['done-3'] = { id: 'ciwait_1', beadId: 'done-3', cellId: 'cell', state: 'resolved', outcome: 'failure', url: 'https://github.com/example/repo/pull/9' };
  f.doc.ciWaits['done-4'] = { id: 'ciwait_2', beadId: 'done-4', cellId: 'cell', state: 'resolved', outcome: 'success', acknowledgedAt: 5 };

  const [c, all] = [await compact(f), await full(f)];
  assert.equal(c.conversation.length, 5);
  assert.ok(!c.conversation.some(m => m.message_id === old.id));
  assert.deepEqual(c.awaiting_response.map(m => m.text), ['Old question still waiting']);
  assert.deepEqual(c.awaiting_response, all.awaiting_response);
  assert.deepEqual(c.unacknowledged_input, all.unacknowledged_input);
  assert.deepEqual(c.withdrawn_by_human, all.withdrawn_by_human);
  assert.deepEqual(c.input_requests, all.input_requests);
  assert.equal(c.input_requests[0].body, f.doc.requests.hreq_000000000001.body);

  const timeless = a => ({ ...a, watchdog: a.watchdog.map(({ age_ms, ...w }) => w) });
  const { ci_waits, queen_launches_to_reconcile, ...attention } = c.attention;
  assert.deepEqual(timeless(attention), timeless(all.attention));
  assert.ok(c.attention.watchdog.some(w => w.kind === 'blocked_status_migrated'));
  assert.deepEqual(c.attention.operations_to_reconcile.map(o => o.op_id), ['op']);
  assert.deepEqual(c.attention.worker_launches_to_reconcile.map(l => l.id), ['l']);
  assert.ok(c.attention.claims_held_by_inactive_sessions.some(s => s.claims.includes('stale')));
  assert.deepEqual(c.attention.missed_input.map(m => m.message_id ? m.excerpt : m.request_id), ['Undelivered human note', 'hreq_000000000002']);
  assert.deepEqual(ci_waits.map(w => [w.id, w.bead_status]), [['ciwait_1', 'closed']]);

  const mine = c.my_requests.find(r => r.id === 'hreq_000000000002');
  assert.equal(mine.delivery.state, 'uncertain');
  assert.equal(mine.answer.text, 'Human answer');
  assert.match(mine.warnings.join('\n'), /could not be confirmed/);
  assert.deepEqual(c.recent_input_requests.map(r => [r.id, r.title]), [['hreq_000000000003', 'Request hreq_000000000003']]);
  assert.equal(mine.title, 'Request hreq_000000000002');
  assert.equal(c.recent_input_requests_omitted, 1);
  assert.equal(c.recent_input_requests[0].body, undefined);
});

test('long attention queues are never trimmed in the compact view', async t => {
  const f = fixture(t);
  for (let i = 0; i < 60; i++) f.message({ author: 'human', sessionId: null, role: undefined, text: `Question ${i}`, response: { required: true, answers: [] } });
  for (let i = 0; i < 55; i++) f.request(`hreq_${String(100 + i).padStart(12, '0')}`, {});
  for (let i = 0; i < 15; i++) f.request(`hreq_${String(200 + i).padStart(12, '0')}`, { requesterSessionId: queen, audience: 'human', state: 'answered', answer: { author: 'human', sessionId: null, text: `Answer ${i}`, at: Date.now() - i * 60000 }, delivery: { state: 'delivered', attempts: [{ id: 'a', at: 1, sessionId: queen }] } });
  for (let i = 0; i < 55; i++) f.request(`hreq_${String(300 + i).padStart(12, '0')}`, { requesterSessionId: queen, audience: 'human' });
  const c = await compact(f);
  assert.equal(c.answers_awaiting_action.length, 15);
  assert.equal(c.my_requests.length, 55);
  assert.equal(c.my_requests[0].id, 'hreq_000000000300');
  assert.equal(c.awaiting_response.length, 50);
  assert.equal(c.awaiting_response_total, 60);
  assert.equal(c.unacknowledged_input_total, 60);
  assert.equal(c.input_requests.length, 55);
});

test('history reads one topic in bounded pages and only what the caller may see', async t => {
  const f = fixture(t);
  for (let i = 0; i < 25; i++) f.message({});
  const first = (await contextTool.handler({ host: f.host, caller: queen }, { history: { thread_id: f.threadId, limit: 10 } })).structuredContent;
  assert.deepEqual(Object.keys(first).sort(), ['cell_id', 'history', 'hive_id']);
  assert.equal(first.history.messages.length, 10);
  assert.equal(first.history.messages.at(-1).text, 'Message 25');
  assert.equal(first.history.more, true);
  const next = (await contextTool.handler({ host: f.host, caller: queen }, { history: { thread_id: f.threadId, before: first.history.next_before, limit: 10 } })).structuredContent.history;
  assert.equal(next.messages.at(-1).text, 'Message 15');
  const unknown = await contextTool.handler({ host: f.host, caller: queen }, { history: { thread_id: 'thr_00000000ffff' } });
  assert.equal(unknown.isError, true);

  const privateTopic = 'thr_000000000002';
  f.doc.threads.cell[privateTopic] = { id: privateTopic, cellId: 'cell', title: 'Private request', beadId: 'work', count: 2, createdAt: 1, lastAt: 2, origin: 'request', requestId: 'hreq_00000000000f' };
  f.doc.requests.hreq_00000000000f = { id: 'hreq_00000000000f', cellId: 'cell', threadId: privateTopic, messageId: 'msg_private01', title: 'SECRET question', body: 'SECRET body', state: 'open', audience: 'queen', requesterSessionId: worker, queenSessionId: queen, revision: 1, routeRevision: 1, contentRevision: 1 };
  f.doc.conversation.cell.push({ id: 'msg_private01', cellId: 'cell', threadId: privateTopic, requestId: 'hreq_00000000000f', author: 'session', sessionId: worker, role: 'worker', text: 'SECRET question', at: 1 }, { id: 'msg_private02', cellId: 'cell', threadId: privateTopic, author: 'session', sessionId: queen, role: 'queen', replyTo: 'msg_private01', text: 'SECRET queen reply', at: 2 });
  const read = caller => contextTool.handler({ host: f.host, caller }, { history: { thread_id: privateTopic } });
  assert.deepEqual((await read(queen)).structuredContent.history.messages.map(m => m.message_id), ['msg_private01', 'msg_private02']);
  const outsider = await read(peer);
  assert.equal(outsider.isError, true);
  assert.equal(outsider.content[0].text, (await contextTool.handler({ host: f.host, caller: peer }, { history: { thread_id: 'thr_00000000ffff' } })).content[0].text);
  assert.doesNotMatch(JSON.stringify(outsider), /SECRET/);
});

test('bead scope is unchanged by the compact default', async t => {
  const f = fixture(t);
  const viaTool = (await contextTool.handler({ host: f.host, caller: worker }, { scope: 'bead', bead_id: 'work' })).structuredContent;
  const direct = await buildContext(f.rt, f.host, { sessionId: worker, cell: f.cell, role: 'worker' }, { scope: 'bead', bead_id: 'work' });
  assert.equal(viaTool.focus.goal, 'Goal of work');
  assert.equal(viaTool.focus.evidence.length, 5);
  assert.equal(viaTool.detail, undefined);
  assert.deepEqual(Object.keys(viaTool).filter(k => k !== 'hive_id'), Object.keys(direct));
});

test('a delivered human answer to a queen request stays until the queen replies to it or settles it', async t => {
  const f = fixture(t);
  const answered = extra => ({ requesterSessionId: queen, audience: 'human', state: 'answered', answer: { author: 'human', sessionId: null, text: 'Proceed with the pending action', at: Date.now() - 2 * DAY, optionId: 'go' }, delivery: { state: 'delivered', attempts: [{ id: 'a', at: 1, sessionId: queen }] }, ...extra });
  const mine = f.request('hreq_000000000099', answered());
  const predecessor = f.request('hreq_000000000097', answered({ requesterSessionId: archived }));
  f.doc.conversation.cell.find(m => m.id === predecessor.messageId).role = 'queen';
  const followed = f.request('hreq_000000000096', answered());
  const early = f.request('hreq_000000000095', answered());
  for (let i = 0; i < 35; i++) f.message({});
  f.message({ requestId: 'hreq_000000000094', replyTo: mine.messageId });
  f.message({ replyTo: followed.messageId });
  f.message({ replyTo: early.messageId, at: Date.now() - 3 * DAY });
  let c = await compact(f);
  assert.deepEqual(c.answers_awaiting_action.map(a => [a.request_id, a.option_id]), [[mine.id, 'go'], [predecessor.id, 'go'], [early.id, 'go']]);
  assert.equal(c.answers_awaiting_action[0].title, `Request ${mine.id}`);
  assert.equal(c.my_requests.length, 0);
  const ack = (await acknowledgeInputTool.handler({ host: f.host, caller: queen }, { message_ids: [mine.id, predecessor.messageId] })).structuredContent;
  assert.deepEqual(ack.acknowledged, [mine.id, predecessor.messageId]);
  c = await compact(f);
  assert.deepEqual(c.answers_awaiting_action.map(a => a.request_id), [early.id]);
});

test('unresolved queen launches and pending resolution notices stay in the compact view', async t => {
  const f = fixture(t);
  f.doc.launches.stuck = { id: 'stuck', cellId: 'cell', state: 'uncertain', sessionId: null, error: 'Launch outcome unknown', generation: 1 };
  f.doc.launches.old = { id: 'old', cellId: 'cell', state: 'pending', sessionId: null, superseded: true, generation: 0 };
  f.doc.launches.done = { id: 'done', cellId: 'cell', state: 'launched', sessionId: queen, generation: 1 };
  const r = f.request('hreq_000000000098', { requesterSessionId: queen, audience: 'human', state: 'resolved', resolution: { reason: 'expired', by: 'hive', at: Date.now() }, resolutionDelivery: { state: 'pending', attempts: [] } });
  for (let i = 0; i < 35; i++) f.message({});
  const c = await compact(f);
  assert.deepEqual(c.attention.queen_launches_to_reconcile.map(l => [l.id, l.state, l.error]), [['stuck', 'uncertain', 'Launch outcome unknown'], ['old', 'pending', undefined]]);
  const row = c.my_requests.find(x => x.id === r.id);
  assert.deepEqual(row.resolutionDelivery, { state: 'pending', attempts: 0 });
  assert.equal(row.resolution.reason, 'expired');
});

test('settlement by reply is recorded on the request and survives conversation pruning', async t => {
  const f = fixture(t);
  const answered = extra => ({ requesterSessionId: queen, audience: 'human', state: 'answered', answer: { author: 'human', sessionId: null, text: 'Proceed', at: 10 }, delivery: { state: 'delivered', attempts: [] }, ...extra });
  const legacy = f.request('hreq_000000000099', answered());
  const pending = f.request('hreq_000000000098', answered());
  const follow = f.message({ replyTo: legacy.messageId, at: 20, ack: { required: true, rev: 1, state: { kind: 'read', at: 25 } } });
  assert.deepEqual((await compact(f)).answers_awaiting_action.map(a => a.request_id), [pending.id]);
  for (let i = 0; i < 2000; i++) f.message({});
  const removed = pruneConversation(f.doc, 'cell');
  assert.ok(removed.includes(follow.id));
  assert.ok(!removed.includes(pending.messageId));
  assert.deepEqual(legacy.answerSettled, { sessionId: queen, at: 20, messageId: follow.id });
  assert.deepEqual((await compact(f)).answers_awaiting_action.map(a => a.request_id), [pending.id]);
  await publish(f.rt, asQueen(f), { text: 'Done', reply_to: pending.messageId });
  assert.equal(pending.answerSettled.sessionId, queen);
  assert.deepEqual((await compact(f)).answers_awaiting_action, []);
});

test('request history pruning keeps human answers awaiting the queen', async t => {
  const f = fixture(t);
  const answered = { requesterSessionId: queen, audience: 'human', state: 'answered', answer: { author: 'human', sessionId: null, text: 'Proceed', at: 10 }, delivery: { state: 'delivered', attempts: [] } };
  const old = f.request('hreq_000000000001', { ...answered, updatedAt: 1 });
  const settled = f.request('hreq_000000000002', { ...answered, updatedAt: 2, answerSettled: { sessionId: queen, at: 11 } });
  for (let i = 3; i <= 502; i++) f.request(`hreq_${i.toString(16).padStart(12, '0')}`, { ...answered, updatedAt: i, answerSettled: { sessionId: queen, at: 11 } });
  await withdrawRequest(f.rt, f.host, queen, { request_id: 'hreq_0000000001f6' });
  assert.ok(f.doc.requests[old.id]);
  assert.ok(!f.doc.requests[settled.id]);
  assert.ok((await compact(f)).answers_awaiting_action.some(x => x.request_id === old.id));
});
