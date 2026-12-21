import test from 'node:test';
import assert from 'node:assert/strict';
import { createPendingActions, pendingLabel, pendingLink } from './pending-actions.js';

test('every pending action reads in plain words', () => {
  assert.deepEqual(pendingLabel('hive-send'), { doing: 'Sending your message', done: 'Your message was sent' });
  assert.equal(pendingLabel('hive-thread-history'), null);
  assert.equal(pendingLabel('hive-unknown'), null);
});

test('links point at the request, topic, message, cell or hive the action touched', () => {
  const hive = { cells: { c1: { requests: { hreq_000000000001: { cellId: 'c1', threadId: 'thr_r', messageId: 'msg_r' } }, messages: [{ id: 'msg_m', threadId: 'thr_m' }] } } };
  assert.deepEqual(pendingLink({ request_id: 'hreq_000000000001' }, hive), { href: '#view=ext:hive:overview&hive=c1&topic=thr_r&message=msg_r', label: 'Open request' });
  assert.deepEqual(pendingLink({ cellId: 'c1', threadId: 'thr_t' }, hive), { href: '#view=ext:hive:overview&hive=c1&topic=thr_t', label: 'Open topic' });
  assert.deepEqual(pendingLink({ cellId: 'c1', messageId: 'msg_m' }, hive), { href: '#view=ext:hive:overview&hive=c1&topic=thr_m&message=msg_m', label: 'Open message' });
  assert.deepEqual(pendingLink({ cellId: 'c1', beadId: 'hive-x' }, hive), { href: '#view=ext:hive:overview&hive=c1&bead=hive-x', label: 'Open cell' });
  assert.deepEqual(pendingLink({ cellId: 'c1', messageId: 'msg_gone' }, hive), { href: '#view=ext:hive:overview&hive=c1', label: 'Open hive' });
  assert.equal(pendingLink({}, hive), null);
});

test('choosing the card\'s link opens it, and a closed card still gets the outcome toast', async () => {
  const opened = [], toasts = [], withdrawn = [];
  let answer;
  const api = { ui: { notify: () => new Promise(r => { answer = r; }), withdraw: id => withdrawn.push(id) } };
  const pending = createPendingActions(() => api, { toast: (text, opts) => { toasts.push({ text, ...opts }); return true; }, open: href => opened.push(href) });
  assert.equal(pending.timedOut('r1', { action: 'hive-send', ids: { cellId: 'c1', threadId: 't1' } }), true);
  answer('open');
  await new Promise(setImmediate);
  assert.deepEqual(opened, ['#view=ext:hive:overview&hive=c1&topic=t1']);
  assert.equal(pending.settled('r1', { ok: true }), true);
  assert.deepEqual(withdrawn, [], 'a card the human already closed is not withdrawn');
  assert.equal(toasts[0].text, 'Your message was sent.');
  assert.equal(pending.settled('r1', { ok: true }), false);
});

test('a request action or send that succeeds while its card is open closes the card without a success toast', () => {
  for (const action of ['hive-request-answer', 'hive-request-dismiss', 'hive-request-retry', 'hive-send']) {
    const toasts = [], withdrawn = [];
    const api = { ui: { notify: () => new Promise(() => {}), withdraw: id => withdrawn.push(id) } };
    const pending = createPendingActions(() => api, { toast: (text, opts) => { toasts.push({ text, ...opts }); return true; } });
    pending.timedOut('r1', { action, ids: { request_id: 'hreq_000000000001', cellId: 'c1', threadId: 't1' } });
    assert.equal(pending.settled('r1', { ok: true }), true);
    assert.deepEqual(withdrawn, ['pending:r1'], action);
    assert.deepEqual(toasts, [], action);
  }
});

test('in-place actions still toast errors, undelivered saves, and successes after a fallback toast', () => {
  const make = (notify = true) => {
    const toasts = [];
    const api = notify ? { ui: { notify: () => new Promise(() => {}), withdraw() {} } } : { ui: {} };
    const pending = createPendingActions(() => api, { toast: (text, opts) => { toasts.push({ text, ...opts }); return true; } });
    pending.timedOut('r1', { action: 'hive-request-answer', ids: { request_id: 'hreq_000000000001' } });
    return { pending, toasts };
  };
  let f = make();
  f.pending.settled('r1', { ok: false, error: 'Request changed.' });
  assert.deepEqual(f.toasts.map(x => [x.text, x.severity]), [['Saving your answer failed: Request changed.', 'error']]);
  f = make();
  f.pending.settled('r1', { ok: true, delivery: { state: 'failed', error: 'Not reachable.' } });
  assert.deepEqual(f.toasts.map(x => x.severity), ['error']);
  f = make(false);
  assert.equal(f.toasts[0].severity, 'warning', 'without cards the wait is a toast');
  f.pending.settled('r1', { ok: true });
  assert.deepEqual(f.toasts.slice(1).map(x => [x.text, x.severity]), [['Your answer was saved.', 'success']], 'a success replaces the warning toast');
});

test('dispose withdraws cards still waiting', () => {
  const withdrawn = [];
  const api = { ui: { notify: () => new Promise(() => {}), withdraw: id => withdrawn.push(id) } };
  const pending = createPendingActions(() => api, { toast: () => true });
  pending.timedOut('r1', { action: 'hive-send', ids: {} });
  pending.dispose();
  assert.deepEqual(withdrawn, ['pending:r1']);
});

function requestFixture(request) {
  const toasts = [], withdrawn = [];
  const api = { ui: { notify: () => new Promise(() => {}), withdraw: id => withdrawn.push(id) } };
  let hive = { cells: { c1: { requests: { [request.id]: request } } } };
  const pending = createPendingActions(() => api, { toast: (text, opts) => { toasts.push({ text, ...opts }); return true; }, getHive: () => hive });
  return { pending, toasts, withdrawn, show: next => { hive = { cells: { c1: { requests: { [next.id]: next } } } }; pending.observe(hive); } };
}

test('a pending answer card closes when the graph shows the human answer, and the late reply adds nothing', () => {
  const open = { id: 'hreq_000000000001', cellId: 'c1', threadId: 't', messageId: 'm', state: 'open' };
  const f = requestFixture(open);
  f.pending.timedOut('r1', { action: 'hive-request-answer', ids: { request_id: open.id } });
  f.show({ ...open, state: 'answered', answer: { author: 'queen' } });
  assert.deepEqual(f.withdrawn, [], 'a queen answer is not the human\'s');
  f.show({ ...open, state: 'answered', answer: { author: 'human' } });
  assert.deepEqual(f.withdrawn, ['pending:r1']);
  assert.deepEqual(f.toasts, [], 'the card shows the answer, so no success toast');
  assert.equal(f.pending.settled('r1', { ok: true }), false);
  assert.deepEqual(f.toasts, []);
});

test('pending dismiss and retry cards close on their own graph change', () => {
  const answered = { id: 'hreq_000000000002', cellId: 'c1', state: 'answered', answer: { author: 'human' }, delivery: { state: 'failed', attempts: [{ id: 'a1' }] } };
  const f = requestFixture(answered);
  f.pending.timedOut('dismiss', { action: 'hive-request-dismiss', ids: { request_id: answered.id } });
  f.pending.timedOut('retry', { action: 'hive-request-retry', ids: { request_id: answered.id } });
  f.show({ ...answered });
  assert.deepEqual(f.withdrawn, [], 'an unchanged answered request is still pending');
  f.show({ ...answered, delivery: { state: 'pending', attempts: [{ id: 'a1' }, { id: 'a2' }] } });
  assert.deepEqual(f.withdrawn, ['pending:retry']);
  f.show({ ...answered, state: 'resolved', resolution: { reason: 'dismissed' } });
  assert.deepEqual(f.withdrawn, ['pending:retry', 'pending:dismiss']);
});

test('a retry whose attempt had already started closes when that attempt settles', () => {
  const answered = { id: 'hreq_000000000003', cellId: 'c1', state: 'answered', answer: { author: 'human' }, delivery: { state: 'pending', attempts: [{ id: 'a1' }, { id: 'a2' }] } };
  const f = requestFixture(answered);
  f.pending.timedOut('retry', { action: 'hive-request-retry', ids: { request_id: answered.id } });
  f.show({ ...answered });
  assert.deepEqual(f.withdrawn, []);
  f.show({ ...answered, delivery: { state: 'failed', error: 'Not reachable.', attempts: [{ id: 'a1' }, { id: 'a2' }] } });
  assert.deepEqual(f.withdrawn, ['pending:retry']);
});

test('a late saved-but-undelivered reply says so instead of claiming success', () => {
  const toasts = [];
  const api = { ui: { notify: () => new Promise(() => {}), withdraw() {} } };
  const pending = createPendingActions(() => api, { toast: (text, opts) => { toasts.push({ text, ...opts }); return true; } });
  pending.timedOut('r1', { action: 'hive-send', ids: { cellId: 'c1', threadId: 't1' } });
  pending.settled('r1', { ok: true, delivery: { state: 'failed', error: 'Not reachable.' } });
  assert.deepEqual(toasts.map(n => [n.severity, n.text]), [['error', 'Saved, but not delivered: Not reachable.']]);
});

test('a late reply keeps the warning when the replied-to message changed', () => {
  const toasts = [];
  const api = { ui: { notify: () => new Promise(() => {}), withdraw() {} } };
  const pending = createPendingActions(() => api, { toast: (text, opts) => { toasts.push({ text, ...opts }); return true; } });
  pending.timedOut('r1', { action: 'hive-send', ids: { cellId: 'c1', threadId: 't1' } });
  pending.settled('r1', { ok: true, ackSettled: false, delivery: { state: 'delivered' } });
  assert.deepEqual(toasts.map(n => n.severity), ['warning']);
  assert.match(toasts[0].text, /not marked answered/);
});

test('a request the board graph keeps only as marks still settles its pending card', () => {
  const open = { id: 'hreq_000000000009', cellId: 'c1', threadId: 't', messageId: 'm', state: 'open' };
  const f = requestFixture(open);
  f.pending.timedOut('r1', { action: 'hive-request-answer', ids: { request_id: open.id } });
  const hive = { cells: { c1: { requests: {}, requestMarks: { [open.id]: { ...open, state: 'answered', answer: { author: 'human' } } } } } };
  assert.deepEqual(pendingLink({ request_id: open.id }, hive), { href: '#view=ext:hive:overview&hive=c1&topic=t&message=m', label: 'Open request' });
  f.pending.observe(hive);
  assert.deepEqual(f.withdrawn, ['pending:r1']);
});

test('a slow request action card starts its body with the Hive name', () => {
  const cards = [];
  const api = { ui: { notify: card => { cards.push(card); return new Promise(() => {}); } } };
  const hive = { cells: { c1: { taskId: 't1', threads: [{ id: 'thr_r', title: 'Release plan' }], requests: { hreq_1: { id: 'hreq_1', cellId: 'c1', threadId: 'thr_r', messageId: 'msg_r', title: 'Pick a date' } } } } };
  const graph = { tasks: { tasks: [{ id: 't1', name: 'Example Hive' }] }, hive };
  const pending = createPendingActions(() => api, { toast: () => true, getHive: () => hive, getGraph: () => graph });
  pending.timedOut('r1', { action: 'hive-request-answer', ids: { request_id: 'hreq_1' } });
  pending.timedOut('r2', { action: 'hive-send', ids: { cellId: 'c1', threadId: 'thr_r' } });
  assert.equal(cards[0].title, 'Saving your answer is taking longer than usual');
  assert.match(cards[0].body, /^Example Hive · Hive has not replied yet\. .*This closes when Hive replies\.$/);
  assert.doesNotMatch(cards[1].body, /Example Hive/);
});
