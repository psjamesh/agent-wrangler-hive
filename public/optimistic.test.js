import test from 'node:test';
import assert from 'node:assert/strict';
import { createOptimistic, LIFETIME_MS } from './optimistic.js';
import { createRequestNotifications, needsHuman } from './requests.js';
import { overlayDetail } from './cell-detail.js';

const request = (extra = {}) => ({ id: 'hreq_1', cellId: 'cell', threadId: 'thr', messageId: 'm_req', title: 'Pick', state: 'open', audience: 'human', routeRevision: 1, revision: 1, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], answer: null, delivery: null, ...extra });
const hiveWith = (cell) => ({ cells: { cell: { id: 'cell', requests: {}, messages: [], requestCounts: { human: 1 }, ...cell } } });

function setup() {
  let clock = 1000;
  const changes = [];
  const o = createOptimistic({ now: () => clock, onChange: (d) => changes.push(d) });
  return { o, changes, tick: (ms) => { clock += ms; } };
}

test('an answer shows as answered at once and stops needing the human', () => {
  const { o, changes } = setup();
  const r = request();
  const hive = hiveWith({ requests: { [r.id]: r } });
  o.answer(r, { option_id: 'b', text: ' why ' });
  assert.equal(changes.length, 1);
  const shown = o.apply(hive).cells.cell;
  const got = shown.requests[r.id];
  assert.equal(got.state, 'answered');
  assert.deepEqual([got.answer.optionId, got.answer.text, got.answer.author], ['b', 'why', 'human']);
  assert.equal(got.optimistic, 'sending');
  assert.equal(needsHuman(got), false);
  assert.equal(shown.requestCounts.human, 0);
  assert.ok(shown.optimisticKey);
  assert.equal(hive.cells.cell.requests[r.id].state, 'open', 'the board copy is not changed');
  o.requestSaved(r.id);
  assert.equal(o.apply(hive).cells.cell.requests[r.id].optimistic, 'saved');
});

test('the graph mark alone keeps the local answer until the full answer arrives', () => {
  const { o } = setup();
  const r = request();
  o.answer(r, { option_id: 'a' });
  const marked = { ...r, state: 'answered', answer: { author: 'human' }, delivery: { state: 'pending' } };
  const mid = o.apply(hiveWith({ requests: { [r.id]: marked } })).cells.cell.requests[r.id];
  assert.equal(mid.answer.optionId, 'a', 'a mark-only copy never renders an empty answer');
  const full = { ...marked, answer: { author: 'human', optionId: 'a', text: null, at: 5 } };
  const hive = hiveWith({ requests: { [r.id]: full } });
  assert.equal(o.apply(hive), hive, 'the server copy wins once it carries the answer');
  assert.equal(o.empty(), true);
});

test('a mark-only notifier pass keeps the local answer for the detail render that follows', () => {
  const { o } = setup();
  const r = request();
  o.answer(r, { option_id: 'a', text: 'Keep it' });
  const compact = { id: 'cell', detailKey: 'new', messages: [], requests: {}, requestMarks: { [r.id]: { id: r.id, state: 'answered', answer: { author: 'human' } } } };
  o.apply(hiveWith(compact));
  assert.equal(o.empty(), false);
  const stale = overlayDetail(compact, { key: 'old', messages: [], requests: { [r.id]: r } });
  const got = o.apply(hiveWith(stale)).cells.cell.requests[r.id];
  assert.deepEqual([got.answer.optionId, got.answer.text], ['a', 'Keep it']);
});

test('multi-question answers keep each answer by question', () => {
  const { o } = setup();
  const r = request({ questions: [{ id: 'q1' }, { id: 'q2' }] });
  o.answer(r, { answers: [{ option_id: 'x', text: '' }, { option_id: null, text: 'own words' }] });
  const got = o.apply(hiveWith({ requests: { [r.id]: r } })).cells.cell.requests[r.id];
  assert.deepEqual(got.answer.answers, [{ questionId: 'q1', optionId: 'x', text: null }, { questionId: 'q2', optionId: null, text: 'own words' }]);
});

test('a dismissal resolves the request at once and settles when the server resolves it', () => {
  const { o } = setup();
  const r = request();
  o.dismiss(r);
  const got = o.apply(hiveWith({ requests: { [r.id]: r } })).cells.cell.requests[r.id];
  assert.equal(got.state, 'resolved');
  assert.equal(got.resolution.reason, 'dismissed');
  o.apply(hiveWith({ requestMarks: { [r.id]: { id: r.id, state: 'resolved', resolution: { reason: 'dismissed' } } } }));
  assert.equal(o.empty(), true);
});

test('a rolled-back answer shows the request open again', () => {
  const { o, changes } = setup();
  const r = request();
  const hive = hiveWith({ requests: { [r.id]: r } });
  o.answer(r, { option_id: 'a' });
  o.rollbackRequest(r.id);
  assert.deepEqual(changes.at(-1), { requestId: r.id, rolledBack: true });
  assert.equal(o.apply(hive), hive);
});

test('an entry the server never confirms lapses', () => {
  const { o, tick } = setup();
  const r = request();
  o.answer(r, { option_id: 'a' });
  tick(LIFETIME_MS + 1);
  const hive = hiveWith({ requests: { [r.id]: r } });
  assert.equal(o.apply(hive), hive);
});

test('a sent message joins its topic after the newest message and goes when the server copy arrives', () => {
  const { o } = setup();
  const messages = [{ id: 'm1', threadId: 'thr', author: 'session', text: 'Q', at: 10, n: 4 }, { id: 'm2', threadId: 'other', author: 'session', text: 'x', at: 11, n: 9 }];
  const local = o.message({ cellId: 'cell', threadId: 'thr', text: 'Yes please', replyTo: 'm1' });
  const shown = o.apply(hiveWith({ messages })).cells.cell.messages;
  const mine = shown.find((m) => m.id === local);
  assert.deepEqual([mine.author, mine.text, mine.replyTo, mine.n, mine.local], ['human', 'Yes please', 'm1', 5, 'sending']);
  o.messageSaved(local, 'm3');
  assert.equal(o.apply(hiveWith({ messages })).cells.cell.messages.find((m) => m.id === local).local, 'saved');
  const hive = hiveWith({ messages: [...messages, { id: 'm3', threadId: 'thr', author: 'human', text: 'Yes please', at: 1001, n: 5 }] });
  assert.equal(o.apply(hive), hive);
  assert.equal(o.empty(), true);
});

test('a server copy that arrives before the reply replaces the local message once', () => {
  const { o } = setup();
  const a = o.message({ cellId: 'cell', threadId: 'thr', text: 'same' });
  o.apply(hiveWith({}));
  const b = o.message({ cellId: 'cell', threadId: 'thr', text: 'same' });
  o.apply(hiveWith({}));
  const one = hiveWith({ messages: [{ id: 'm9', threadId: 'thr', author: 'human', text: 'same', at: 1000, n: 2 }] });
  const shown = o.apply(one).cells.cell.messages;
  assert.deepEqual(shown.map((m) => m.id), ['m9', b], 'one server copy settles one local message');
  assert.equal(shown.some((m) => m.id === a), false);
  assert.deepEqual(o.apply(one).cells.cell.messages.map((m) => m.id), ['m9', b], 'and only one, across renders');
});

test('an earlier identical message does not stand in for a new send', () => {
  const { o } = setup();
  const old = { id: 'old', threadId: 'thr', author: 'human', text: 'Yes', at: 999, n: 1 };
  const local = o.message({ cellId: 'cell', threadId: 'thr', text: 'Yes' });
  const hive = hiveWith({ messages: [old] });
  assert.ok(o.apply(hive).cells.cell.messages.some((m) => m.id === local));
  assert.ok(o.apply(hive).cells.cell.messages.some((m) => m.id === local));
  const reply = hiveWith({ messages: [old, { id: 'r1', threadId: 'thr', author: 'human', text: 'Yes', replyTo: 'x', at: 1001, n: 2 }] });
  assert.ok(o.apply(reply).cells.cell.messages.some((m) => m.id === local), 'a reply to another message is not this send');
  const mine = hiveWith({ messages: [old, { id: 'new', threadId: 'thr', author: 'human', text: 'Yes', at: 1001, n: 2 }] });
  assert.equal(o.apply(mine), mine);
});

test('a failed message is rolled back', () => {
  const { o } = setup();
  const hive = hiveWith({});
  const local = o.message({ cellId: 'cell', threadId: 'thr', text: 'nope' });
  o.rollbackMessage(local);
  assert.equal(o.apply(hive), hive);
});

test('answering withdraws the request toast at once, and a rollback raises it again', () => {
  const shown = [], withdrawn = [];
  const api = { settings: () => ({}), ui: { notify: (args) => { shown.push(args.id); return new Promise(() => {}); }, withdraw: (id) => withdrawn.push(id) } };
  const notify = createRequestNotifications(api);
  const { o } = setup();
  const r = request();
  const hive = hiveWith({ requests: { [r.id]: r } });
  notify(hiveWith({}));
  notify(o.apply(hive));
  assert.equal(shown.length, 1);
  o.answer(r, { option_id: 'a' });
  notify(o.apply(hive));
  assert.deepEqual(withdrawn, [shown[0]], 'the toast goes before any server reply or graph');
  notify(o.apply(hive));
  assert.equal(shown.length, 1, 'a stale graph does not raise it again');
  o.rollbackRequest(r.id);
  notify.forget(r.id);
  notify(o.apply(hive));
  assert.equal(shown.length, 2, 'a failed answer needs the human again');
});
