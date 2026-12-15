import { schema } from './helpers/host-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MetadataStore } from '../server/metadata-store.js';
import * as requests from '../server/requests.js';
import { configHandlers } from '../server/handlers.js';
import { hideTool } from '../server/manifest.js';
import { workTools } from './helpers/tools.mjs';
import { DEFAULT_REQUEST_DETAIL } from '../server/tools.js';

const queen = '11111111-1111-4111-8111-111111111111';
const worker = '22222222-2222-4222-8222-222222222222';
const other = '33333333-3333-4333-8333-333333333333';
const successor = '44444444-4444-4444-8444-444444444444';
const tool = name => workTools.find(t => t.name === name);
const topic = { new_topic: { title: 'Choose the API', reason: 'Test topic.' } };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-receipts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const metadata = new MetadataStore({ file: path.join(dir, 'metadata.json') });
  metadata.mutate(d => { d.cells.cell = { id: 'cell', taskId: 'task', enabled: true, queenSessionId: queen, queenGeneration: 1 }; });
  const members = new Map([[queen, { sessionId: queen, taskId: 'task' }], [worker, { sessionId: worker, taskId: 'task' }], [other, { sessionId: other, taskId: 'task' }], [successor, { sessionId: successor, taskId: 'task' }]]);
  const sent = [];
  const rt = { paths: { attachmentDir: dir, root: dir }, metadata, pendingParticipants: new Map(), changed() {}, log() {}, snapshots: { graph: { beads: {} }, current: { error: null } } };
  const host = { schema, stores: { hive: rt }, sessions: { get: id => members.get(id) }, tasks: { forSession: id => ({ taskId: members.get(id)?.taskId }) }, deliver: async (id, text) => { sent.push({ id, text }); return { mode: 'live' }; } };
  rt.host = host;
  const call = async (name, caller, args) => {
    const out = await tool(name).handler({ host, caller }, args);
    if (!out.isError) assert.deepEqual(JSON.parse(out.content[0].text), out.structuredContent);
    return out;
  };
  return { rt, host, members, sent, call };
}
const ask = { title: 'Keep the old API?', body: 'A long explanation of why the old API matters.'.repeat(20), options: [{ id: 'keep', label: 'Keep it (Recommended)' }, { id: 'drop', label: 'Drop it' }] };

test('request tools keep returning the full request unless a receipt is asked for', async t => {
  const f = fixture(t);
  assert.equal(DEFAULT_REQUEST_DETAIL, 'full');
  const full = await f.call('hive_request_input', worker, { ...ask, ...topic });
  assert.equal(full.structuredContent.body, ask.body);
  assert.equal(full.structuredContent.options.length, 2);
  const receipt = (await f.call('hive_request_input', worker, { ...ask, title: 'Second', thread_id: full.structuredContent.threadId, response_detail: 'receipt' })).structuredContent;
  assert.equal(receipt.schema, 'hive-request-receipt/1');
  assert.equal(receipt.body, undefined);
  assert.equal(receipt.title, undefined);
  assert.deepEqual(receipt.option_ids, ['keep', 'drop']);
  const stored = f.rt.metadata.read().requests[receipt.id];
  assert.deepEqual([receipt.revision, receipt.routeRevision, receipt.contentRevision], [stored.revision, stored.routeRevision, stored.contentRevision]);
  assert.equal(receipt.state, 'open');
  assert.equal(receipt.audience, 'queen');
  assert.equal(receipt.queenNotification.state, 'delivered');
  assert.match(receipt.link, new RegExp(receipt.messageId));
  assert.match(receipt.next_step, /Queued with queen/);
  assert.ok(JSON.stringify(receipt).length < JSON.stringify(full.structuredContent).length / 2);
});

test('receipt revisions drive the next forward and answer, and those receipts speak to the queen', async t => {
  const f = fixture(t);
  const created = (await f.call('hive_request_input', worker, { ...ask, ...topic, response_detail: 'receipt' })).structuredContent;
  const forwarded = (await f.call('hive_forward_request', queen, { request_id: created.id, revision: created.revision, route_revision: created.routeRevision, title: 'Plain title', body: 'Plain body', response_detail: 'receipt' })).structuredContent;
  assert.equal(forwarded.audience, 'human');
  assert.equal(forwarded.routeRevision, created.routeRevision + 1);
  assert.equal(forwarded.forwarded.by, queen);
  assert.equal(forwarded.body, undefined);
  assert.match(forwarded.next_step, /Forwarded to the human/);
  const replay = (await f.call('hive_forward_request', queen, { request_id: created.id, revision: created.revision, route_revision: created.routeRevision, title: 'Plain title', body: 'Plain body', response_detail: 'receipt' })).structuredContent;
  assert.equal(replay.revision, forwarded.revision);

  const second = (await f.call('hive_request_input', worker, { ...ask, title: 'Another', thread_id: created.threadId, response_detail: 'receipt' })).structuredContent;
  const answered = (await f.call('hive_answer_request', queen, { request_id: second.id, revision: second.revision, route_revision: second.routeRevision, option_id: 'keep', text: 'Keep it for now', response_detail: 'receipt' })).structuredContent;
  assert.equal(answered.state, 'answered');
  assert.equal(answered.answer.author, 'queen');
  assert.equal(answered.answer.optionId, 'keep');
  assert.equal(answered.answer.text, undefined);
  assert.equal(answered.delivery.state, 'delivered');
  assert.match(answered.next_step, /delivered to the requester/);
  const full = (await f.call('hive_answer_request', queen, { request_id: second.id, revision: second.revision, route_revision: second.routeRevision, option_id: 'keep', text: 'Keep it for now' })).structuredContent;
  assert.equal(full.answer.text, 'Keep it for now');
  assert.equal(full.body, ask.body);
});

test('receipts keep no-queen routing, uncertain delivery and a stale rewrite', async t => {
  const f = fixture(t);
  f.members.get(queen).archived = true;
  const lone = (await f.call('hive_request_input', worker, { ...ask, ...topic, response_detail: 'receipt' })).structuredContent;
  assert.equal(lone.audience, 'human');
  assert.equal(lone.routeReason, 'no-queen');
  assert.ok(lone.warnings.includes('No queen in this hive'));
  f.members.get(queen).archived = false;

  const r = (await f.call('hive_request_input', worker, { ...ask, title: 'Uncertain', thread_id: lone.threadId, response_detail: 'receipt' })).structuredContent;
  f.host.deliver = async () => { throw new Error('socket closed'); };
  const out = await f.call('hive_answer_request', queen, { request_id: r.id, revision: r.revision, route_revision: r.routeRevision, option_id: 'drop', response_detail: 'receipt' });
  assert.equal(out.isError, undefined);
  const receipt = out.structuredContent;
  assert.equal(receipt.delivery.state, 'uncertain');
  assert.equal(receipt.delivery.attempts, 1);
  assert.equal(receipt.delivery.latest_attempt.sessionId, worker);
  assert.match(receipt.warnings.join('\n'), /could not be confirmed.*never resend blindly/);
  assert.match(receipt.next_step, /Do not answer again/);
  assert.doesNotMatch(receipt.next_step, /retry/i);

  f.host.deliver = async () => ({ mode: 'live' });
  const s = (await f.call('hive_request_input', worker, { ...ask, title: 'Rewrite', thread_id: lone.threadId, dedupe_key: 'rw', response_detail: 'receipt' })).structuredContent;
  const fw = (await f.call('hive_forward_request', queen, { request_id: s.id, revision: s.revision, route_revision: s.routeRevision, title: 'Rewritten', response_detail: 'receipt' })).structuredContent;
  await f.call('hive_request_input', worker, { ...ask, title: 'Rewrite', body: 'Changed body', thread_id: lone.threadId, dedupe_key: 'rw' });
  const stale = requests.requestReceipt(f.rt, f.rt.metadata.read().requests[fw.id], queen);
  assert.match(stale.warnings.join('\n'), /earlier version/);
  assert.match(stale.next_step, /refresh the rewrite/);
});

test('an answer that arrives before the request call returns comes back in full', async t => {
  const f = fixture(t);
  f.host.deliver = async (id, text) => {
    const requestId = text.match(/hreq_[0-9a-f]{12}/)?.[0];
    if (id === queen && requestId) {
      const r = f.rt.metadata.read().requests[requestId];
      await requests.answerRequest(f.rt, { ...f.host, deliver: async () => ({ mode: 'live' }) }, queen, { request_id: r.id, revision: r.revision, route_revision: r.routeRevision, text: 'Already decided: keep it' });
    }
    return { mode: 'live' };
  };
  const receipt = (await f.call('hive_request_input', worker, { title: 'Quick question', body: 'Keep it?', ...topic, response_detail: 'receipt' })).structuredContent;
  assert.equal(receipt.state, 'answered');
  assert.equal(receipt.answer.author, 'queen');
  assert.equal(receipt.answer.text, 'Already decided: keep it');
  assert.match(receipt.next_step, /Recover the attributed answer/);
});

test('the browser answer handler still returns the whole request', async t => {
  const f = fixture(t);
  const r = (await f.call('hive_request_input', queen, { ...ask, ...topic })).structuredContent;
  let reply;
  await configHandlers.find(h => h.type === 'hive-request-answer').handler({ request_id: r.id, revision: r.revision, route_revision: r.routeRevision, option_id: 'keep', receipt: 'browser-1' }, f.host, x => { reply = x; });
  assert.equal(reply.ok, true);
  assert.equal(reply.request.body, ask.body);
  assert.equal(reply.request.schema, undefined);
});

test('hive_read_request serves the requester and the current queen, and hides the request from everyone else', async t => {
  const f = fixture(t);
  const r = (await f.call('hive_request_input', worker, { ...ask, ...topic, response_detail: 'receipt' })).structuredContent;
  const mine = (await f.call('hive_read_request', worker, { request_id: r.id })).structuredContent;
  assert.equal(mine.request.body, ask.body);
  assert.deepEqual(mine.request.options.map(o => o.id), ['keep', 'drop']);
  const queenRead = (await f.call('hive_read_request', queen, { request_id: r.id })).structuredContent;
  assert.equal(queenRead.request.id, r.id);
  assert.match(queenRead.next_step, /Still queued with you/);

  const denied = await f.call('hive_read_request', other, { request_id: r.id });
  const unknown = await f.call('hive_read_request', other, { request_id: 'hreq_000000000000' });
  assert.equal(denied.isError, true);
  assert.equal(denied.content[0].text, unknown.content[0].text);

  f.rt.metadata.mutate(d => { d.cells.cell.queenSessionId = successor; d.cells.cell.queenGeneration = 2; });
  assert.equal((await f.call('hive_read_request', successor, { request_id: r.id })).structuredContent.request.body, ask.body);
  const former = await f.call('hive_read_request', queen, { request_id: r.id });
  assert.equal(former.content[0].text, unknown.content[0].text);

  f.members.get(worker).taskId = 'elsewhere';
  assert.equal(hideTool({ host: f.host, caller: worker, tool: 'hive_read_request' }), false);
  assert.equal((await f.call('hive_read_request', worker, { request_id: r.id })).structuredContent.request.id, r.id);
});
