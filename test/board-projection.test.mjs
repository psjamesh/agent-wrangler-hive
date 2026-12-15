import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import client, { createUi } from '../public/client.js';
import { projectForGraph, compactForBoard } from '../server/projection.js';
import { configHandlers } from '../server/handlers.js';
import { needsRows, inboxRows } from '../public/global-inbox.js';
import { cellMetrics } from '../public/cell-metrics.js';
import { topicPriorities, topicTitles } from '../public/conversation.js';
import { createCellDetails, overlayDetail } from '../public/cell-detail.js';

const tid = (name) => `thr_${createHash('sha1').update(name).digest('hex').slice(0, 12)}`;
const session = (id, threadId, at, extra = {}) => ({ id, threadId, author: 'session', sessionId: 'worker', role: 'worker', text: `Update ${id}`, at, ack: { required: true, rev: 1, state: { kind: 'read' } }, ...extra });

function fixture() {
  const conversation = [];
  for (let t = 0; t < 30; t++) for (let i = 0; i < 4; i++) conversation.push(session(`m${t}-${i}`, tid(`topic${t}`), t * 10 + i));
  conversation.push(session('unread1', tid('topic3'), 400, { ack: { required: true, rev: 1 }, replyTo: 'm3-0' }));
  conversation.push(session('unread2', tid('topic7'), 401, { ack: { required: true, rev: 1 } }));
  conversation.push({ id: 'ask', threadId: tid('topic9'), author: 'human', text: 'What next?', at: 402, response: { required: true } });
  conversation.push({ id: 'rmsg', threadId: tid('request'), author: 'session', sessionId: 'worker', requestId: 'r1', text: 'Decide', at: 403 });
  conversation.push({ id: 'old-rmsg', threadId: tid('old-request'), author: 'session', sessionId: 'worker', requestId: 'r0', text: 'Old decision', at: 5 });
  const requests = {
    r1: { id: 'r1', cellId: 'live', audience: 'human', state: 'open', createdAt: 403, title: 'Decide', body: 'Choose', threadId: tid('request'), messageId: 'rmsg', requesterSessionId: 'worker' },
    r0: { id: 'r0', cellId: 'live', audience: 'human', state: 'closed', createdAt: 5, title: 'Old decision', body: 'Old', threadId: tid('old-request'), messageId: 'old-rmsg', requesterSessionId: 'worker', answer: { author: 'human', text: 'Done' } },
  };
  const threads = Object.fromEntries([...new Set(conversation.map(m => m.threadId))].map((id, i) => [id, { id, title: `Topic ${i}`, createdAt: i }]));
  const doc = { cells: { live: { id: 'live', taskId: 't1', enabled: true, rootBeadId: 'r', queenSessionId: 'q', position: { q: 0, r: 0 } } }, conversation: { live: conversation }, threads: { live: threads }, inbox: {}, bindings: {}, beadLayout: {}, arrangeAspect: {}, restoreNotices: {}, operations: {}, launches: {}, requests, archived: {} };
  const runtime = { metadata: { read: () => doc, cells: () => Object.values(doc.cells) }, beads: { status: { state: 'ready' } }, paths: {} };
  const project = () => projectForGraph({ runtime, snapshot: { graph: { beads: { r: { id: 'r', title: 'Live', kind: 'goal', status: 'in_progress' } }, edges: [] } } });
  return { doc, project };
}

function uiFor() {
  const values = new Map();
  client.register({ api: { storage: { get: k => values.get(k), set: (k, v) => values.set(k, v), remove: k => values.delete(k) } }, register() {} });
  return createUi();
}

test('the board graph keeps what the overview reads and leaves the conversation for the open hive', () => {
  const f = fixture();
  const full = f.project();
  const { graph, details } = compactForBoard(full);
  const before = full.cells.live, after = graph.cells.live;
  assert.ok(JSON.stringify(graph).length < JSON.stringify(full).length / 2);
  assert.deepEqual(Object.keys(after.requests), ['r1']);
  assert.equal(after.requestTotal, 2);
  assert.deepEqual(after.requestMarks, { r0: { id: 'r0', cellId: 'live', threadId: tid('old-request'), messageId: 'old-rmsg', state: 'closed', answer: { author: 'human' } } });
  assert.deepEqual(after.messages.map(m => m.id).sort(), ['ask', 'm3-0', 'rmsg', 'unread1', 'unread2']);
  assert.deepEqual(after.threads, before.threads);
  assert.deepEqual(after.inbox, before.inbox);
  const detail = details.get('live');
  assert.equal(detail.key, after.detailKey);
  assert.deepEqual(detail.messages, before.messages);
  assert.deepEqual(detail.requests, before.requests);
  assert.equal(detail.threads, undefined);
  const ui = uiFor();
  const ctx = h => ({ hive: h, graph: { sessions: [] }, ui });
  for (const kind of ['human', 'queen']) assert.deepEqual(inboxRows(ctx(graph), [after], kind), inboxRows(ctx(full), [before], kind), kind);
  assert.deepEqual(needsRows(ctx(graph), [after]), needsRows(ctx(full), [before]));
  assert.deepEqual(cellMetrics(ctx(graph), after), cellMetrics(ctx(full), before));
  assert.deepEqual(topicPriorities(after, graph, ui), topicPriorities(before, full, ui));
  assert.deepEqual(topicTitles(after, graph, ui), topicTitles(before, full, ui));
});

test('the detail key follows the conversation and nothing else', () => {
  const f = fixture();
  const key = () => compactForBoard(f.project()).graph.cells.live.detailKey;
  const first = key();
  f.doc.cells.live.position = { q: 4, r: 1 };
  assert.equal(key(), first);
  f.doc.conversation.live[0] = { ...f.doc.conversation.live[0], reaction: 'ok' };
  f.doc.conversation.live.push(session('later', tid('topic29'), 500));
  assert.notEqual(key(), first);
});

test('hive-cell-detail serves the cached detail and repeats nothing the tab holds', async () => {
  const handler = configHandlers.find(h => h.type === 'hive-cell-detail');
  const f = fixture();
  const { details } = compactForBoard(f.project());
  let changed = 0;
  const rt = { cellDetail: id => details.get(id) || null, metadata: { epoch: 'e1' }, changed: () => { changed += 1; } };
  const call = msg => new Promise(resolve => handler.handler(msg, { stores: { hive: rt } }, resolve));
  const got = await call({ cellId: 'live' });
  assert.equal(got.ok, true);
  assert.equal(got.metaEpoch, 'e1');
  assert.equal(got.messages.length, details.get('live').messages.length);
  assert.deepEqual(await call({ cellId: 'live', known: got.key }), { op: 'hive-cell-detail', requestId: null, ok: true, cellId: 'live', key: got.key, metaEpoch: 'e1', unchanged: true });
  const missing = await call({ cellId: 'gone' });
  assert.equal(missing.ok, false);
  assert.equal(changed, 0, 'a read never triggers a rebuild, even when it fails');
});

function board() {
  const sent = [];
  let clock = 0, changes = 0;
  const timers = new Set();
  const details = createCellDetails({ send: (frame, opts) => sent.push({ frame, opts }), onChange: () => { changes += 1; }, now: () => clock, later: (fn, ms) => { const t = { fn, at: clock + ms }; timers.add(t); return t; }, cancel: t => timers.delete(t) });
  const tick = ms => { clock += ms; for (const t of [...timers]) if (t.at <= clock) { timers.delete(t); t.fn(); } };
  return { sent, details, tick, timers, changes: () => changes };
}

const compactHive = (key, extra = {}) => ({
  metaEpoch: 'e1',
  cells: {
    live: { id: 'live', detailKey: key, messages: [{ id: 'new', threadId: 'b' }], threads: [{ id: 'b', title: 'B', lastAt: 2 }, { id: 'a', title: 'A', lastAt: 1 }], requests: { r2: { id: 'r2', state: 'open', audience: 'human' } }, ...extra },
    other: { id: 'other', detailKey: 'x', messages: [], requests: {} },
  },
});

test('the open hive asks once for its detail and keeps the overview untouched', () => {
  const b = board();
  const hive = compactHive('k1');
  assert.equal(b.details.apply(hive, null), hive);
  const loading = b.details.apply(hive, 'live');
  assert.equal(loading.cells.live.detailLoading, true);
  assert.equal(loading.cells.live.threads, hive.cells.live.threads);
  assert.equal(loading.cells.other, hive.cells.other);
  b.details.apply(hive, 'live');
  assert.equal(b.sent.length, 1);
  assert.deepEqual(b.sent[0].frame, { type: 'hive-cell-detail', cellId: 'live' });
  assert.equal(b.sent[0].opts.quiet, true);
  b.sent[0].opts.onReply({ ok: true, cellId: 'live', key: 'k1', metaEpoch: 'e1', messages: [{ id: 'old', threadId: 'a' }, { id: 'new', threadId: 'b' }], requests: { r1: { id: 'r1', state: 'closed' }, r2: { id: 'r2', state: 'open' } } });
  assert.equal(b.changes(), 1);
  const open = b.details.apply(hive, 'live');
  assert.equal(open, b.details.apply(hive, 'live'), 'unchanged inputs keep the same object');
  assert.deepEqual(open.cells.live.messages.map(m => m.id), ['old', 'new']);
  assert.deepEqual(Object.keys(open.cells.live.requests), ['r1', 'r2']);
  assert.equal(b.sent.length, 1);
});

test('a newer graph keeps the held detail, overlaid, until the current one arrives', () => {
  const b = board();
  b.details.apply(compactHive('k1'), 'live');
  b.sent[0].opts.onReply({ ok: true, key: 'k1', metaEpoch: 'e1', messages: [{ id: 'old', threadId: 'a', text: 'held' }], requests: { r1: { id: 'r1', state: 'open', audience: 'human' } } });
  const next = compactHive('k2');
  next.cells.live.messages = [{ id: 'old', threadId: 'a', text: 'edited' }, { id: 'newer', threadId: 'c' }];
  next.cells.live.threads = [{ id: 'c', title: 'C' }, { id: 'a', title: 'A' }];
  next.cells.live.requests = { r3: { id: 'r3', state: 'open', audience: 'human' } };
  const cell = b.details.apply(next, 'live').cells.live;
  assert.deepEqual(cell.messages.map(m => [m.id, m.text]), [['old', 'edited'], ['newer', undefined]]);
  assert.deepEqual(cell.threads.map(t => t.id), ['c', 'a']);
  assert.deepEqual(Object.keys(cell.requests).sort(), ['r1', 'r3']);
  assert.equal(cell.detailLoading, undefined);
  assert.equal(b.sent.length, 2);
  assert.equal(b.sent[1].frame.known, 'k1');
});

test('a failed or stale reply is retried later rather than in a loop', () => {
  const b = board();
  const hive = compactHive('k1');
  b.details.apply(hive, 'live');
  b.sent[0].opts.onReply({ ok: false, error: 'busy' });
  b.details.apply(hive, 'live');
  assert.equal(b.sent.length, 1);
  b.tick(5000);
  b.details.apply(hive, 'live');
  assert.equal(b.sent.length, 2);
  b.sent[1].opts.onReply({ ok: true, key: 'k1', metaEpoch: 'e0', messages: [], requests: {} });
  assert.equal(b.details.apply(hive, 'live').cells.live.detailLoading, true, 'another epoch is never shown');
  b.details.apply({ ...hive, metaEpoch: 'e2' }, 'live');
  assert.equal(b.sent.length, 3, 'a new epoch asks again at once');
});

test('a reply the graph has not caught up with is not asked for again', () => {
  const b = board();
  const hive = compactHive('k1');
  b.details.apply(hive, 'live');
  b.sent[0].opts.onReply({ ok: true, key: 'k2', metaEpoch: 'e1', messages: [], requests: {} });
  b.details.apply(hive, 'live');
  b.details.apply(hive, 'live');
  assert.equal(b.sent.length, 1);
  b.details.apply(compactHive('k2'), 'live');
  assert.equal(b.sent.length, 1);
});

test('returning to a hive fetches the detail dropped when another hive opened', () => {
  const b = board();
  const hive = compactHive('k1');
  b.details.apply(hive, 'live');
  b.sent[0].opts.onReply({ ok: true, key: 'k1', metaEpoch: 'e1', messages: [{ id: 'history', threadId: 'b' }], requests: {} });
  assert.equal(b.details.apply(hive, 'live').cells.live.detailLoading, undefined);
  b.details.apply(hive, 'other');
  assert.equal(b.details.apply(hive, 'live').cells.live.detailLoading, true);
  assert.deepEqual(b.sent.filter(s => s.frame.cellId === 'live').map(s => s.frame), [{ type: 'hive-cell-detail', cellId: 'live' }, { type: 'hive-cell-detail', cellId: 'live' }]);
});

test('an unchanged reply for a copy no longer held asks again at once for the whole detail', () => {
  const b = board();
  b.details.apply(compactHive('k1'), 'live');
  b.sent[0].opts.onReply({ ok: true, key: 'k1', metaEpoch: 'e1', messages: [], requests: {} });
  b.details.apply(compactHive('k2'), 'live');
  assert.equal(b.sent[1].frame.known, 'k1');
  b.details.apply(compactHive('k2'), 'other');
  b.sent[1].opts.onReply({ ok: true, key: 'k1', metaEpoch: 'e1', unchanged: true });
  b.details.apply(compactHive('k2'), 'live');
  const live = b.sent.filter(s => s.frame.cellId === 'live');
  assert.equal(live.length, 3);
  assert.equal(live[2].frame.known, undefined);
});

test('a held request the graph has since settled takes the graph\'s marks', async () => {
  const { needsHuman } = await import('../public/requests.js');
  const r = { id: 'r', cellId: 'live', audience: 'human', state: 'open', title: 'Choose', delivery: { state: 'pending', attempts: [{ id: 'a1' }] } };
  const gone = { id: 'gone', cellId: 'live', audience: 'human', state: 'open', title: 'Hidden since' };
  const got = { key: 'old', messages: [], requests: { r, gone } };
  const cell = { id: 'live', detailKey: 'new', messages: [], requests: {}, requestMarks: { r: { id: 'r', state: 'answered', answer: { author: 'human' }, delivery: { state: 'delivered', attempts: [{ id: 'a1' }] } } } };
  const out = overlayDetail(cell, got);
  assert.deepEqual(Object.keys(out.requests), ['r']);
  assert.equal(out.requests.r.title, 'Choose');
  assert.equal(out.requests.r.state, 'answered');
  assert.equal(Object.values(out.requests).filter(needsHuman).length, 0);
});

test('a failed load wakes the open hive to retry without waiting for another graph', () => {
  const b = board();
  const hive = compactHive('k1');
  b.details.apply(hive, 'live');
  b.sent[0].opts.onReply({ ok: false, error: 'timeout', timeout: true });
  assert.equal(b.timers.size, 1);
  const before = b.changes();
  b.tick(4999);
  assert.equal(b.changes(), before);
  b.tick(1);
  assert.equal(b.changes(), before + 1, 'the retry rerenders once');
  b.details.apply(hive, 'live');
  assert.equal(b.sent.length, 2);
  b.sent[1].opts.onReply({ ok: false, error: 'busy' });
  b.details.apply(hive, 'other');
  assert.equal(b.timers.size, 0, 'leaving the hive cancels its retry');
});

test('the board graph keeps in full every request the Needs you views count', () => {
  const f = fixture();
  const states = [['open'], ['answered', 'pending'], ['answered', 'failed'], ['answered', 'uncertain'], ['answered', 'delivered'], ['closed'], ['dismissed']];
  const audiences = [['human'], ['queen'], ['route-repair', { forwarded: true }], ['route-repair', { routeReason: 'no-queen' }], ['route-repair', {}]];
  let n = 0;
  for (const [state, delivery] of states) for (const [audience, extra = {}] of audiences) {
    const id = `x${n++}`;
    f.doc.requests[id] = { id, cellId: 'live', audience, ...extra, state, createdAt: 600 + n, title: id, body: id, threadId: tid('topic29'), messageId: `m29-${n % 4}`, requesterSessionId: 'worker', ...(delivery ? { answer: { author: 'human', text: 'ok' }, delivery: { state: delivery, attempts: [{ id: 'a1' }] } } : {}) };
  }
  const full = f.project();
  const { graph } = compactForBoard(full);
  const ui = uiFor();
  const ctx = h => ({ hive: h, graph: { sessions: [] }, ui });
  assert.deepEqual(needsRows(ctx(graph), [graph.cells.live]), needsRows(ctx(full), [full.cells.live]));
  assert.deepEqual(cellMetrics(ctx(graph), graph.cells.live), cellMetrics(ctx(full), full.cells.live));
  for (const [id, r] of Object.entries(full.cells.live.requests)) assert.ok(graph.cells.live.requests[id] || graph.cells.live.requestMarks[id]?.state === r.state, id);
});
