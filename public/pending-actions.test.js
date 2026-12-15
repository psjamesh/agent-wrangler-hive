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

test('dispose withdraws cards still waiting', () => {
  const withdrawn = [];
  const api = { ui: { notify: () => new Promise(() => {}), withdraw: id => withdrawn.push(id) } };
  const pending = createPendingActions(() => api, { toast: () => true });
  pending.timedOut('r1', { action: 'hive-send', ids: {} });
  pending.dispose();
  assert.deepEqual(withdrawn, ['pending:r1']);
});
