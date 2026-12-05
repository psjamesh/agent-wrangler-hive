import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HiveRuntime } from '../server/runtime.js';
import { collectWatchdog, createWatchdog, digestText } from '../server/watchdog.js';
import { appendDrift, DRIFT_KINDS } from '../server/thread-drift.js';

const MIN = 60000;
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-drift-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rt = new HiveRuntime({ env: { AW_DATA_DIR: dir } });
  let now = 200000000;
  const sessions = { queen: {}, worker: { status: 'working', lastActivity: now } };
  const sent = [];
  const host = { stores: { hive: rt }, sessions: { get: id => sessions[id] }, deliver: async (id, text) => { sent.push({ id, text }); return { mode: 'live' }; } };
  rt.metadata.lifetime.attach(rt, host);
  const beads = { root: { id: 'root', status: 'open', kind: 'goal' }, ws: { id: 'ws', parentId: 'root', status: 'open', kind: 'workstream' }, work: { id: 'work', parentId: 'ws', status: 'in_progress', ownerSessionId: 'worker', updatedAt: now } };
  rt.snapshots = { current: { loadedAt: now, error: null, graph: { beads, edges: [] } }, get graph() { return this.current.graph; } };
  rt.beads.status.state = 'ready';
  rt.metadata.mutate(d => { d.cells.cell = { id: 'cell', rootBeadId: 'root', enabled: true, queenSessionId: 'queen' }; });
  const watchdog = createWatchdog({ runtime: rt, host, now: () => now });
  const flags = () => collectWatchdog(rt, host, rt.metadata.cell('cell'), now).filter(f => DRIFT_KINDS.has(f.kind));
  return { rt, host, beads, sent, watchdog, flags, now: () => now, advance: ms => { now += ms; } };
}

test('a drift note reaches the queen once, privately, with thread ids, and leaves no standing flag', async t => {
  const f = fixture(t);
  f.rt.metadata.mutate(d => appendDrift(d, 'cell', { kind: 'missing_destination', thread_id: 'thr_aaaaaaaaaaaa', message_id: 'msg_aaaaaaaaaaaa', bead_id: 'work', session_id: 'worker', started: true }, f.now()));
  assert.deepEqual(f.flags().map(x => [x.kind, x.thread_id]), [['missing_destination', 'thr_aaaaaaaaaaaa']]);
  await f.watchdog.run();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].id, 'queen');
  assert.match(f.sent[0].text, /private to you/);
  assert.match(f.sent[0].text, /Thread thr_aaaaaaaaaaaa\./);
  assert.match(f.sent[0].text, /Do not post or summarise this digest/);
  assert.match(f.sent[0].text, /warnings only; the watchdog moved nothing/);
  assert.deepEqual(f.flags(), []);
  assert.deepEqual(Object.values(f.rt.metadata.cell('cell').watchdogFlags || {}).filter(x => DRIFT_KINDS.has(x.kind)), []);
  assert.equal(f.rt.metadata.read().threadDrift.cell[0].notice.state, 'delivered');
  await f.watchdog.run();
  assert.equal(f.sent.length, 1);
});

test('a new-topic note is dropped once the human message it names is answered', async t => {
  const f = fixture(t);
  f.rt.metadata.mutate(d => {
    d.conversation.cell = [{ id: 'msg_human000001', author: 'human', threadId: 'thr_bbbbbbbbbbbb', beadId: 'work', at: f.now(), response: { required: true, answers: [] } }];
    appendDrift(d, 'cell', { kind: 'topic_beside_unanswered', thread_id: 'thr_cccccccccccc', message_id: 'msg_cccccccccccc', bead_id: 'work', session_id: 'worker', pending: [{ message_id: 'msg_human000001', thread_id: 'thr_bbbbbbbbbbbb' }] }, f.now());
  });
  const [flag] = f.flags();
  assert.deepEqual(flag.thread_ids, ['thr_cccccccccccc', 'thr_bbbbbbbbbbbb']);
  f.rt.metadata.mutate(d => { d.conversation.cell[0].response.answers.push({ messageId: 'msg_answer00001' }); });
  assert.deepEqual(f.flags(), []);
  await f.watchdog.run();
  assert.equal(f.sent.length, 0);
});

test('an implicit request topic whose cell then finishes in another topic is noted once', async t => {
  const f = fixture(t);
  const at = f.now();
  f.rt.metadata.mutate(d => {
    d.threads.cell = {
      thr_request00001: { id: 'thr_request00001', origin: 'request', requestId: 'hreq_000000000001', beadId: 'work', createdAt: at },
      thr_explicit0001: { id: 'thr_explicit0001', origin: 'request', requestId: 'hreq_000000000002', beadId: 'work', createdAt: at, reason: 'Separate decision.' },
      thr_parent000001: { id: 'thr_parent000001', origin: 'new', beadId: 'ws', createdAt: at - MIN },
    };
    d.requests.hreq_000000000001 = { id: 'hreq_000000000001', cellId: 'cell', threadId: 'thr_request00001', state: 'answered' };
    d.requests.hreq_000000000002 = { id: 'hreq_000000000002', cellId: 'cell', threadId: 'thr_explicit0001', state: 'answered' };
    d.conversation.cell = [
      { id: 'msg_req0000001', author: 'session', sessionId: 'worker', requestId: 'hreq_000000000001', threadId: 'thr_request00001', beadId: 'work', at },
      { id: 'msg_done000001', author: 'session', sessionId: 'queen', threadId: 'thr_parent000001', beadId: 'work', at: at + MIN },
    ];
  });
  f.advance(2 * MIN);
  await f.watchdog.run();
  assert.equal(f.sent.length, 0);
  Object.assign(f.beads.work, { status: 'closed', closedAt: new Date(f.now()).toISOString() });
  await f.watchdog.run();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /request topic thr_request00001 for work was opened implicitly, but the work finished in topic thr_parent000001/);
  assert.match(f.sent[0].text, /Thread thr_request00001, thr_parent000001\./);
  assert.doesNotMatch(f.sent[0].text, /thr_explicit0001/);
  f.advance(MIN);
  await f.watchdog.run();
  assert.equal(f.sent.length, 1);
  assert.equal(f.rt.metadata.read().threadDrift.cell.length, 1);
});

test('a request pruned from history still counts as settled for completion elsewhere', async t => {
  const f = fixture(t);
  const at = f.now();
  f.rt.metadata.mutate(d => {
    d.threads.cell = {
      thr_request00001: { id: 'thr_request00001', origin: 'request', requestId: 'hreq_000000000001', beadId: 'work', createdAt: at },
      thr_parent000001: { id: 'thr_parent000001', origin: 'new', beadId: 'ws', createdAt: at - MIN },
    };
    d.conversation.cell = [{ id: 'msg_done000001', author: 'session', sessionId: 'queen', threadId: 'thr_parent000001', beadId: 'work', at: at + MIN }];
  });
  Object.assign(f.beads.work, { status: 'closed', closedAt: new Date(at + 2 * MIN).toISOString() });
  f.advance(3 * MIN);
  await f.watchdog.run();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /request_topic_completed_elsewhere/);
});

test('digest lines carry thread ids and mark recovered notices as needing no action', () => {
  const text = digestText([
    { cellId: 'cell', flag: { kind: 'unanswered_message', reason: 'Human message is awaiting the queen’s answer.', message_id: 'msg_x', thread_id: 'thr_x', age_ms: 31 * MIN } },
    { cellId: 'cell', flag: { kind: 'missing_helper_recovered', reason: 'Automatically ended a helper binding.', bead_id: 'work', age_ms: 0 } },
  ]);
  assert.match(text, /Message msg_x\. Thread thr_x\. Age 31 minutes\./);
  assert.match(text, /Notice only; no action needed\./);
  assert.match(text, /recovered, resolved or unchanged items need no message/);
  assert.doesNotMatch(text, /Thread drift items/);
});

test('hive_context shows drift flags to the queen only', async t => {
  const { buildContext } = await import('./helpers/tools.mjs');
  const f = fixture(t), queen = '11111111-1111-4111-8111-111111111111', worker = '22222222-2222-4222-8222-222222222222';
  const sessions = { [queen]: { sessionId: queen, taskId: 'task' }, [worker]: { sessionId: worker, taskId: 'task' } };
  const get = f.host.sessions.get;
  f.host.sessions.get = id => sessions[id] || get(id);
  f.host.tasks = { get: () => ({ name: 'Synthetic task' }), forSession: () => ({ taskId: 'task' }) };
  f.host.sessions.forTask = () => [];
  f.rt.metadata.mutate(d => {
    Object.assign(d.cells.cell, { queenSessionId: queen, taskId: 'task' });
    appendDrift(d, 'cell', { kind: 'missing_destination', thread_id: 'thr_aaaaaaaaaaaa', message_id: 'msg_aaaaaaaaaaaa', session_id: worker, started: true });
  });
  f.rt.snapshots.refresh = async () => f.rt.snapshots.current;
  for (const bead of Object.values(f.beads)) bead.evidence = [];
  const kinds = async (sessionId, role) => (await buildContext(f.rt, f.host, { sessionId, role, cell: f.rt.metadata.cell('cell') })).attention.watchdog.map(x => x.kind);
  assert.ok((await kinds(queen, 'queen')).includes('missing_destination'));
  assert.ok(!(await kinds(worker, 'worker')).includes('missing_destination'));
});

test('the board projection omits drift flags', async t => {
  const { projectForGraph } = await import('../server/projection.js');
  const f = fixture(t);
  f.rt.metadata.mutate(d => { d.cells.cell.watchdogFlags = { a: { kind: 'missing_destination' }, b: { kind: 'stalled_worker' } }; });
  const cell = projectForGraph({ runtime: f.rt, snapshot: f.rt.snapshots.current }).cells.cell;
  assert.deepEqual(Object.keys(cell.watchdogFlags), ['b']);
});

test('drift items beyond the digest cap stay pending and arrive in the next digest', async t => {
  const f = fixture(t);
  f.rt.metadata.mutate(d => {
    d.conversation.cell = Array.from({ length: 4 }, (_, i) => ({ id: `msg_human00000${i}`, author: 'human', threadId: `thr_human000000${i}`, at: f.now() - 31 * MIN, response: { required: true, answers: [] } }));
    for (let i = 0; i < 9; i++) appendDrift(d, 'cell', { kind: 'missing_destination', thread_id: `thr_drift00000${i}`, message_id: `msg_drift00000${i}`, started: true }, f.now());
  });
  await f.watchdog.run();
  assert.equal(f.sent.length, 1);
  const first = f.sent[0].text;
  assert.equal((first.match(/^- /gm) || []).length, 10);
  assert.match(first, /3 more thread drift item\(s\) will follow/);
  const shownFirst = [...first.matchAll(/thr_drift00000(\d)/g)].map(m => m[1]);
  assert.equal(new Set(shownFirst).size, 6);
  assert.equal(f.flags().length, 3);
  await f.watchdog.run();
  assert.equal(f.sent.length, 2);
  const shownSecond = [...f.sent[1].text.matchAll(/thr_drift00000(\d)/g)].map(m => m[1]);
  assert.deepEqual([...new Set([...shownFirst, ...shownSecond])].sort(), ['0', '1', '2', '3', '4', '5', '6', '7', '8']);
  assert.doesNotMatch(f.sent[1].text, /will follow/);
  assert.deepEqual(f.flags(), []);
});
