import { schema } from './helpers/host-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MetadataStore } from '../server/metadata-store.js';
import * as requests from '../server/requests.js';
import { configHandlers } from '../server/handlers.js';
import { withinGrace } from '../server/background-delivery.js';
import { createRequestNotifications } from '../public/requests.js';
import { createWithTopic } from './helpers/destinations.mjs';

const createRequest = createWithTopic((...a) => requests.createRequest(...a));
const queen = '11111111-1111-4111-8111-111111111111';
const worker = '22222222-2222-4222-8222-222222222222';
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-bg-delivery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const metadata = new MetadataStore({ file: path.join(dir, 'metadata.json') });
  metadata.mutate(d => { d.cells.cell = { id: 'cell', taskId: 'task', enabled: true, queenSessionId: queen, queenGeneration: 1 }; });
  const members = new Map([[queen, { sessionId: queen, taskId: 'task' }], [worker, { sessionId: worker, taskId: 'task' }]]);
  const held = [], logs = [];
  let changes = 0, slow = false, refuse = false;
  const rt = { paths: { attachmentDir: dir, root: dir }, metadata, pendingParticipants: new Map(), deliveryGraceMs: 20, changed() { changes += 1; }, log: line => logs.push(line), snapshots: { graph: { beads: {} }, current: { error: 'Beads unavailable' } } };
  const host = {
    schema, stores: { hive: rt }, sessions: { get: id => members.get(id) }, tasks: { get: () => ({ name: 'Task' }), forSession: id => ({ taskId: members.get(id)?.taskId }) },
    deliver: (id, text) => slow ? new Promise(resolve => held.push({ id, text, resolve })) : Promise.resolve(refuse ? { mode: 'error', error: 'Not reachable.' } : { mode: 'live' }),
  };
  rt.host = host;
  return { rt, host, held, logs, changes: () => changes, slow: on => { slow = on; }, refuse: on => { refuse = on; } };
}

async function act(f, type, msg) {
  let reply;
  await configHandlers.find(h => h.type === type).handler(msg, f.host, out => { reply = out; });
  return reply;
}

test('a message to a compacting queen is confirmed once saved and its failure lands on the message badge', async t => {
  const f = fixture(t);
  f.slow(true);
  const startedAt = Date.now();
  const reply = await act(f, 'hive-send', { cellId: 'cell', newThread: { title: 'Slow queen' }, text: 'Are you there?' });
  assert.equal(reply.ok, true);
  assert.ok(Date.now() - startedAt < 1000, 'the reply does not wait for delivery');
  assert.equal(reply.delivery.state, 'pending');
  assert.equal(f.held.length, 1);
  const message = () => f.rt.metadata.read().conversation.cell.find(m => m.id === reply.messageId);
  assert.equal(message().delivery.state, 'pending');
  const before = f.changes();
  f.held[0].resolve({ mode: 'error', error: 'The agent is still compacting its context.' });
  await flush();
  assert.equal(message().delivery.state, 'failed');
  assert.match(message().delivery.error, /compacting/);
  assert.ok(f.changes() > before, 'the board is told the delivery settled');
});

test('a late successful delivery marks the message delivered', async t => {
  const f = fixture(t);
  f.slow(true);
  const reply = await act(f, 'hive-send', { cellId: 'cell', newThread: { title: 'Slow queen' }, text: 'Hello' });
  assert.equal(reply.delivery.state, 'pending');
  f.held[0].resolve({ mode: 'live' });
  await flush();
  assert.equal(f.rt.metadata.read().conversation.cell.find(m => m.id === reply.messageId).delivery.state, 'delivered');
});

test('a fast delivery still reports its outcome in the reply', async t => {
  const f = fixture(t);
  const reply = await act(f, 'hive-send', { cellId: 'cell', newThread: { title: 'Quick queen' }, text: 'Hello' });
  assert.equal(reply.delivery.state, 'delivered');
});

test('a human answer is confirmed once saved and a late delivery failure raises the repair card', async t => {
  const f = fixture(t);
  const created = await createRequest(f.rt, f.host, queen, { title: 'Approve API?', body: 'Preserve the old API?' });
  assert.equal(created.audience, 'human');
  f.slow(true);
  const reply = await act(f, 'hive-request-answer', { request_id: created.id, revision: created.revision, route_revision: created.routeRevision, text: 'Yes', receipt: 'answer-1' });
  assert.equal(reply.ok, true);
  assert.equal(reply.request.state, 'answered');
  assert.equal(reply.request.delivery.state, 'pending');
  assert.equal(f.held.length, 1);
  assert.equal(f.held[0].id, queen);
  f.held[0].resolve({ mode: 'error', error: 'The agent is still compacting its context.' });
  await flush();
  const saved = f.rt.metadata.read().requests[created.id];
  assert.equal(saved.delivery.state, 'failed');
  const cards = [];
  const api = { settings: () => ({}), ui: { notify: card => { cards.push(card); return new Promise(() => {}); }, withdraw() {} } };
  const notify = createRequestNotifications(api);
  notify({ cells: { cell: { requests: {} } } });
  notify({ cells: { cell: { requests: { [saved.id]: saved } } } });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, 'Hive answer needs delivery repair');
});

test('a slow retry of an answer delivery replies with the current pending request', async t => {
  const f = fixture(t);
  const created = await createRequest(f.rt, f.host, queen, { title: 'Approve API?', body: 'Preserve the old API?' });
  f.refuse(true);
  const answered = await requests.humanAnswer(f.rt, f.host, { request_id: created.id, revision: created.revision, route_revision: created.routeRevision, text: 'Yes', receipt: 'answer-1' });
  assert.equal(answered.delivery.state, 'failed');
  f.refuse(false);
  f.slow(true);
  const reply = await act(f, 'hive-request-retry', { request_id: created.id, revision: answered.revision, route_revision: answered.routeRevision });
  assert.equal(reply.ok, true);
  assert.equal(reply.request.delivery.state, 'pending');
  f.held[0].resolve({ mode: 'live' });
  await flush();
  assert.equal(f.rt.metadata.read().requests[created.id].delivery.state, 'delivered');
});

test('withinGrace returns fast results, rethrows fast failures and logs late ones', async () => {
  const logs = [];
  let changes = 0;
  const rt = { deliveryGraceMs: 20, log: line => logs.push(line), changed() { changes += 1; } };
  assert.deepEqual(await withinGrace(rt, async () => 'done'), { pending: false, value: 'done' });
  await assert.rejects(withinGrace(rt, async () => { throw new Error('refused'); }), /refused/);
  let fail;
  const late = await withinGrace(rt, () => new Promise((_, reject) => { fail = reject; }), { label: 'slow thing' });
  assert.equal(late.pending, true);
  fail(new Error('gone'));
  assert.equal(await late.settled, undefined);
  assert.deepEqual(logs, ['hive: slow thing failed after Hive replied: gone']);
  assert.equal(changes, 1);
});

test('a human message, answer or dismissal replies once saved without waiting out the delivery grace', async t => {
  const f = fixture(t);
  f.rt.deliveryGraceMs = 60000;
  f.slow(true);
  const timed = async (type, msg) => { const at = Date.now(); const reply = await act(f, type, msg); return { reply, ms: Date.now() - at }; };
  const sent = await timed('hive-send', { cellId: 'cell', newThread: { title: 'Busy queen' }, text: 'Hello' });
  assert.equal(sent.reply.ok, true);
  assert.equal(sent.reply.delivery.state, 'pending');
  assert.ok(sent.ms < 1000, `hive-send replied after ${sent.ms} ms`);
  const created = await createRequest(f.rt, f.host, queen, { title: 'Approve API?', body: 'Preserve the old API?' });
  const answered = await timed('hive-request-answer', { request_id: created.id, revision: created.revision, route_revision: created.routeRevision, text: 'Yes', receipt: 'answer-1' });
  assert.equal(answered.reply.request.state, 'answered');
  assert.ok(answered.ms < 1000, `hive-request-answer replied after ${answered.ms} ms`);
  const other = await createRequest(f.rt, f.host, queen, { title: 'Second?', body: 'Another' });
  const dismissed = await timed('hive-request-dismiss', { request_id: other.id, revision: other.revision, route_revision: other.routeRevision, receipt: 'dismiss-1' });
  assert.equal(dismissed.reply.request.resolution.reason, 'dismissed');
  assert.ok(dismissed.ms < 1000, `hive-request-dismiss replied after ${dismissed.ms} ms`);
  assert.ok(f.held.length >= 2, 'deliveries keep running after the reply');
  for (const h of f.held) h.resolve({ mode: 'live' });
  await flush();
  assert.equal(f.rt.metadata.read().requests[created.id].delivery.state, 'delivered');
});
