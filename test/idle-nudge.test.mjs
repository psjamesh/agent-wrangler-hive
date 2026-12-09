import { schema } from './helpers/host-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MetadataStore } from '../server/metadata-store.js';
import { recordHumanInput, deliver, deliveryText, acknowledgeInput, publish as rawPublish } from '../server/conversation.js';
import { nudgeIdleQueens, IDLE_NUDGE_GRACE_MS } from '../server/idle-nudge.js';
import { createManifest } from '../server/manifest.js';
import { createWatchdog } from '../server/watchdog.js';
import { buildGraph } from '../server/bead-model.js';
import { publishWithTopic } from './helpers/destinations.mjs';
const publish = publishWithTopic(rawPublish);

const queen = '11111111-1111-4111-8111-111111111111';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-idle-nudge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const metadata = new MetadataStore({ file: path.join(root, 'metadata.json') });
  metadata.mutate(d => { d.cells.cell = { id: 'cell', taskId: 'task', rootBeadId: 'root', enabled: true, queenSessionId: queen, queenGeneration: 1 }; });
  const graph = buildGraph([{ id: 'root', title: 'Root', status: 'open' }]);
  const rt = { metadata, paths: { root, attachmentDir: root }, changed() {}, log() {}, recover: async () => {}, workerRestores: new Map(), pendingParticipants: new Map(), snapshots: { graph, current: { loadedAt: 1 }, refresh: async () => {}, maybeRefresh() {} }, beads: { status: { state: 'ready' } } };
  const sent = [], members = new Map([[queen, { sessionId: queen, taskId: 'task', status: 'idle' }]]);
  const host = { schema, stores: { hive: rt }, sessions: { get: id => members.get(id), forTask: () => [...members.values()] }, tasks: { get: () => ({ name: 'Example' }), forSession: () => ({ taskId: 'task' }) }, deliver: async (id, text) => { sent.push({ id, text }); return { mode: 'live' }; } };
  rt.host = host;
  rt.watchdog = createWatchdog({ runtime: rt, host });
  const actor = { cell: metadata.cell('cell'), sessionId: queen, role: 'queen' };
  const sweep = () => createManifest({ dir: root }).sweeps.find(s => s.id === 'refresh').run({ host });
  const nudges = () => sent.filter(s => s.text.includes('unanswered in Hive'));
  const age = (id, ms = IDLE_NUDGE_GRACE_MS + 1000) => metadata.mutate(d => {
    const a = d.conversation.cell.find(m => m.id === id).delivery.attempts.at(-1);
    a.at -= ms; a.finishedAt -= ms;
  });
  const send = async (text, extra = {}) => {
    const m = await recordHumanInput(rt, { cellId: 'cell', text, newThread: { title: text }, ...extra });
    assert.equal((await deliver(rt, host, { cellId: 'cell', messageId: m.id })).state, 'delivered');
    return m;
  };
  return { rt, host, sent, members, actor, sweep, nudges, age, send };
}

test('the delivered [Hive] message ends with a reminder to answer in Hive', () => {
  const text = deliveryText({ cell: { id: 'cell', queenSessionId: queen }, taskName: 'Task', message: { id: 'msg_1', text: 'List the questions here' } });
  const last = text.split('\n').at(-1);
  assert.match(last, /hive_publish reply_to msg_1/);
  assert.match(last, /hive_request_input reply_to msg_1/);
  assert.match(last, /cannot see your terminal/);
  assert.match(last, /"here" means this Hive topic/);
  assert.ok(text.indexOf('List the questions here') < text.indexOf(last));
});

test('the reminder follows attachments and is left off completion suggestions', () => {
  const message = { id: 'msg_1', text: 'See file', attachments: [{ file: 'a.txt', mime: 'text/plain', size: 1 }] };
  const text = deliveryText({ cell: { queenSessionId: queen }, taskName: 'Task', message, attachmentDir: '/tmp/x' });
  assert.ok(text.indexOf('a.txt') < text.indexOf('hive_publish reply_to msg_1'));
  const suggestion = deliveryText({ cell: { queenSessionId: queen }, taskName: 'Task', message: { id: 'msg_s', text: 'Ready?', completionSuggestion: true } });
  assert.doesNotMatch(suggestion, /hive_publish reply_to/);
});

test('an idle queen with an unanswered delivered message is nudged exactly once', async t => {
  const f = fixture(t);
  const m = await f.send('List the questions here');
  await f.sweep();
  assert.equal(f.nudges().length, 0, 'no nudge inside the grace period');
  f.age(m.id);
  await f.sweep();
  assert.equal(f.nudges().length, 1);
  assert.equal(f.nudges()[0].id, queen);
  assert.match(f.nudges()[0].text, new RegExp(`reply_to: ${m.id} \\(topic: List the questions here\\)`));
  assert.match(f.nudges()[0].text, /cannot see your terminal/);
  assert.match(f.nudges()[0].text, /will not repeat/);
  const saved = f.rt.metadata.read().conversation.cell.find(x => x.id === m.id);
  assert.equal(saved.idleNudge.state, 'delivered');
  assert.equal(saved.idleNudge.sessionId, queen);
  await f.sweep();
  assert.equal(f.nudges().length, 1, 'never repeated');
});

test('several unanswered messages share one nudge', async t => {
  const f = fixture(t);
  const a = await f.send('First'), b = await f.send('Second');
  f.age(a.id); f.age(b.id);
  await f.sweep();
  assert.equal(f.nudges().length, 1);
  assert.match(f.nudges()[0].text, /2 human messages/);
  assert.ok(f.nudges()[0].text.includes(a.id) && f.nudges()[0].text.includes(b.id));
});

test('no nudge while the queen works, after an answer, or after an acknowledgement', async t => {
  const f = fixture(t);
  const working = await f.send('Still working');
  const answered = await f.send('Answered');
  const acked = await f.send('Acknowledged');
  for (const m of [working, answered, acked]) f.age(m.id);
  await publish(f.rt, f.actor, { text: 'Here they are', reply_to: answered.id });
  acknowledgeInput(f.rt, f.actor, { message_ids: [acked.id] });
  f.members.get(queen).status = 'working';
  await f.sweep();
  assert.equal(f.nudges().length, 0);
  f.members.get(queen).status = 'idle';
  await f.sweep();
  assert.equal(f.nudges().length, 1);
  assert.ok(f.nudges()[0].text.includes(working.id));
  assert.ok(!f.nudges()[0].text.includes(answered.id));
  assert.ok(!f.nudges()[0].text.includes(acked.id));
});

test('undelivered messages and dormant or archived queens get no nudge', async t => {
  const f = fixture(t);
  const pending = await recordHumanInput(f.rt, { cellId: 'cell', text: 'Never delivered', newThread: { title: 'Never delivered' } });
  await nudgeIdleQueens(f.rt, f.host, { deliver: async () => ({ state: 'delivered' }), now: Date.now() + 10 * IDLE_NUDGE_GRACE_MS });
  assert.equal(f.rt.metadata.read().conversation.cell.find(x => x.id === pending.id).idleNudge, undefined);
  const m = await f.send('Delivered');
  f.age(m.id);
  for (const state of [{ dormant: true }, { archived: true }]) {
    Object.assign(f.members.get(queen), { dormant: false, archived: false }, state);
    await f.sweep();
    assert.equal(f.nudges().length, 0);
  }
});

test('completion suggestions and messages older than the unanswered-message window get no nudge', async t => {
  const f = fixture(t);
  const old = await f.send('Weeks old');
  f.age(old.id);
  f.rt.metadata.mutate(d => { d.conversation.cell.find(x => x.id === old.id).at -= 31 * 60000; });
  f.rt.metadata.mutate(d => {
    d.threads.cell.thr_s = { id: 'thr_s', title: 'Close it', origin: 'new', titleBy: 'hive' };
    d.conversation.cell.push({ id: 'msg_s', cellId: 'cell', author: 'human', text: 'Is A ready to close?', completionSuggestion: true, threadId: 'thr_s', at: Date.now() - 120000, delivery: { state: 'delivered', sessionId: queen, attempts: [{ id: 'try_s', sessionId: queen, at: Date.now() - 120000, finishedAt: Date.now() - 120000, state: 'delivered' }] }, acknowledgedAt: null, response: { required: true, answers: [] } });
  });
  await f.sweep();
  assert.equal(f.nudges().length, 0);
  f.rt.metadata.mutate(d => { d.cells.cell.watchdogSettings = { messageMinutes: 60 }; });
  await f.sweep();
  assert.equal(f.nudges().length, 1, 'the window follows the hive setting');
  assert.ok(f.nudges()[0].text.includes(old.id));
  assert.ok(!f.nudges()[0].text.includes('msg_s'));
});

test('a message past the digest window but delivered late gets the digest only, not a nudge too', async t => {
  const f = fixture(t);
  const m = await f.send('Delayed input');
  f.age(m.id);
  f.rt.metadata.mutate(d => { d.conversation.cell.find(x => x.id === m.id).at -= 31 * 60000; });
  await f.sweep();
  assert.equal(f.nudges().length, 0);
  assert.equal(f.sent.filter(x => x.text.includes('Watchdog attention') && x.text.includes(m.id)).length, 1);
});

function secondHive(f) {
  const queen2 = '22222222-2222-4222-8222-222222222222';
  f.members.set(queen2, { sessionId: queen2, taskId: 'task2', status: 'idle' });
  f.rt.metadata.mutate(d => {
    d.cells.cell2 = { id: 'cell2', taskId: 'task2', enabled: true, queenSessionId: queen2, queenGeneration: 1 };
    d.conversation.cell2 = [{ ...structuredClone(d.conversation.cell[0]), id: 'msg_second', cellId: 'cell2', delivery: { state: 'delivered', sessionId: queen2, attempts: [{ at: Date.now() - 120000, finishedAt: Date.now() - 120000 }] } }];
  });
  return queen2;
}

for (const [name, change] of [
  ['hands over', (f) => f.rt.metadata.mutate(d => { d.cells.cell2.queenSessionId = 'successor'; d.cells.cell2.queenGeneration++; })],
  ['starts working', (f, queen2) => { f.members.get(queen2).status = 'working'; }],
  ['answers', (f, queen2) => f.rt.metadata.mutate(d => { d.conversation.cell2[0].response.answers.push({ messageId: 'msg_reply', sessionId: queen2 }); })],
  ['acknowledges', (f, queen2) => f.rt.metadata.mutate(d => { d.conversation.cell2[0].acknowledgedAt = Date.now(); d.conversation.cell2[0].acknowledgedBy = queen2; })],
]) {
  test(`a later queen that ${name} during an earlier queen's send is not nudged`, async t => {
    const f = fixture(t);
    const a = await f.send('First queen input');
    f.age(a.id);
    const queen2 = secondHive(f);
    const sent = [];
    await nudgeIdleQueens(f.rt, f.host, { now: Date.now, deliver: async (id) => {
      sent.push(id);
      if (id === queen) { await Promise.resolve(); change(f, queen2); }
      return { state: 'delivered' };
    } });
    assert.deepEqual(sent, [queen]);
    assert.equal(f.rt.metadata.read().conversation.cell2[0].idleNudge, undefined);
  });
}

test('a later queen still idle and unanswered after an earlier send is nudged', async t => {
  const f = fixture(t);
  const a = await f.send('First queen input');
  f.age(a.id);
  const queen2 = secondHive(f);
  const sent = [];
  await nudgeIdleQueens(f.rt, f.host, { now: Date.now, deliver: async (id) => { sent.push(id); return { state: 'delivered' }; } });
  assert.deepEqual(sent, [queen, queen2]);
});
