import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nextRunAt } from '../server/schedule-time.js';
import { validateSchedule } from '../public/schedule.js';
import { MetadataStore } from '../server/metadata-store.js';
import { buildGraph } from '../server/bead-model.js';
import { setRoutine, runRoutines, routineState } from '../server/routines.js';
import { awaitingQueen, publish, updateThread } from '../server/conversation.js';
import { projectForGraph } from '../server/projection.js';
import { missedInput } from '../server/missed-input.js';

const config = { name: 'Daily check-in', days: [1, 2, 3, 4, 5], time: '09:00', timeZone: 'Europe/London', message: 'Run the daily check-in.' };
const iso = n => new Date(n).toISOString();

test('validation rejects malformed schedules and preserves a normalized IANA schedule', () => {
  assert.deepEqual(validateSchedule({ ...config, name: ' Daily check-in ', days: [5, 1] }), { ...config, days: [1, 5], enabled: true, targetThreadId: null });
  assert.equal(validateSchedule({ ...config, targetThreadId: 'thr_0123456789ab' }).targetThreadId, 'thr_0123456789ab');
  assert.equal(validateSchedule({ ...config, targetThreadId: '' }).targetThreadId, null);
  for (const patch of [{ targetThreadId: 'general' }, { targetThreadId: 7 }, { days: [] }, { days: [1, 1] }, { days: [7] }, { days: ['1'] }, { time: '9:00' }, { time: '24:00' }, { timeZone: 'Invalid/Zone' }, { timeZone: '+01:00' }, { message: '' }, { name: '' }, { enabled: 'yes' }]) assert.throws(() => validateSchedule({ ...config, ...patch }));
});

test('next run obeys weekdays, a strict boundary and fractional-offset time zones', () => {
  assert.equal(iso(nextRunAt(config, Date.parse('2026-11-20T09:00:00Z'))), '2026-11-23T09:00:00.000Z');
  assert.equal(iso(nextRunAt({ ...config, timeZone: 'Asia/Kathmandu' }, Date.parse('2026-11-18T00:00:00Z'))), '2026-11-18T03:15:00.000Z');
});

test('DST skips missing local times and runs repeated local times only at their first occurrence', () => {
  const s = { ...config, days: [0], time: '01:30' };
  assert.equal(iso(nextRunAt(s, Date.parse('2026-03-28T00:00:00Z'))), '2026-04-05T00:30:00.000Z');
  assert.equal(iso(nextRunAt(s, Date.parse('2026-10-24T00:00:00Z'))), '2026-10-25T00:30:00.000Z');
  assert.equal(iso(nextRunAt(s, Date.parse('2026-10-25T00:30:00Z'))), '2026-11-01T01:30:00.000Z');
  assert.equal(iso(nextRunAt({ ...s, timeZone: 'America/New_York' }, Date.parse('2026-11-01T05:30:00Z'))), '2026-11-08T06:30:00.000Z');
  assert.equal(iso(nextRunAt({ ...s, time: '02:15', timeZone: 'Australia/Lord_Howe' }, Date.parse('2026-10-03T00:00:00Z'))), '2026-10-10T15:15:00.000Z');
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-routines-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'metadata.json');
  const metadata = new MetadataStore({ file });
  const cell = { id: 'cell_test', taskId: 'task', enabled: true, rootBeadId: 'root', queenSessionId: 'queen', queens: [] };
  metadata.mutate(d => { d.cells[cell.id] = cell; });
  const raws = { root: { id: 'root', title: 'Goal', status: 'open', metadata: { hive_kind: 'goal' } } };
  const sent = [], errors = [];
  const host = { tasks: { get: () => ({ name: 'Example' }), forSession: () => null }, sessions: { get: id => ({ sessionId: id, status: 'working' }) }, deliver: async (id, text) => { sent.push({ id, text }); return { mode: 'live' }; } };
  const rt = { metadata, pendingParticipants: new Map(), host, log: e => errors.push(e), changed() {}, snapshots: {}, beads: {
    status: { state: 'ready' },
  } };
  rt.snapshots.refresh = async () => {
    rt.snapshots.graph = buildGraph(Object.values(raws));
    rt.snapshots.hierarchyCurrent = true;
    rt.snapshots.current = { graph: rt.snapshots.graph, loadedAt: Date.now(), error: null };
    return rt.snapshots.current;
  };
  rt.snapshots.invalidate = () => {};
  rt.snapshots.refresh();
  host.stores = { hive: rt };
  const actor = { role: 'human', sessionId: null, cell, cells: [{ cell, role: 'human' }] };
  return { rt, host, cell, actor, raws, sent, errors, file, create: schedule => setRoutine(rt, host, actor, { action: 'create', schedule: { ...config, ...schedule } }) };
}

test('schedules are durable records with dedicated topics and leave the work graph unchanged', async t => {
  const f = fixture(t);
  const before = structuredClone(f.rt.snapshots.graph);
  const [a, b] = await Promise.all([f.create(), f.create({ name: 'Other' })]);
  assert.ok(a.schedule_id);
  assert.notEqual(a.schedule_id, b.schedule_id);
  assert.deepEqual(f.rt.snapshots.graph, before);
  f.rt.metadata = new MetadataStore({ file: f.file });
  const record = f.rt.metadata.read().routines[a.schedule_id];
  assert.equal(record.timeZone, config.timeZone);
  assert.ok(record.threadId);
  const topic = f.rt.metadata.read().threads[f.cell.id][record.threadId];
  assert.equal(topic.scheduleId, record.id);
  assert.equal(topic.beadId, null);
});

test('catch-up fires once, concurrent ticks and restart cannot double fire, next cadence follows local time', async t => {
  const f = fixture(t);
  const { schedule_id } = await f.create();
  f.rt.metadata.mutate(d => { d.routines[schedule_id].nextRunAt = Date.parse('2026-11-16T09:00:00Z'); });
  await f.rt.snapshots.refresh();
  const now = Date.parse('2026-11-18T12:00:00Z');
  await Promise.all([runRoutines(f.rt, f.host, now), runRoutines(f.rt, f.host, now)]);
  f.rt.metadata = new MetadataStore({ file: f.file });
  await runRoutines(f.rt, f.host, now);
  const messages = f.rt.metadata.read().conversation[f.cell.id];
  assert.equal(messages.length, 1);
  assert.equal(iso(routineState(f.rt, f.rt.metadata.read().routines[schedule_id]).nextRunAt), '2026-11-19T09:00:00.000Z');
  assert.equal(f.sent.length, 1);
  assert.equal(messages[0].text, 'Scheduled: Daily check-in\n\nRun the daily check-in.');
  assert.equal(awaitingQueen(messages[0]), true);
  assert.equal(messages[0].delivery.attempts.length, 1);
  assert.equal(f.errors.length, 0);
});

test('fires target the replacement queen and reuse one dedicated topic, and queen replies settle scheduled input', async t => {
  const f = fixture(t);
  const { schedule_id } = await f.create();
  f.rt.metadata.mutate(d => { d.cells[f.cell.id].queenSessionId = 'replacement'; });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  assert.deepEqual(f.sent.map(s => s.id), ['replacement', 'replacement']);
  const list = f.rt.metadata.read().conversation[f.cell.id];
  assert.equal(new Set(list.map(m => m.threadId)).size, 1);
  assert.equal(f.rt.metadata.read().threads[f.cell.id][list[0].threadId].scheduleId, schedule_id);
  await publish(f.rt, { role: 'queen', sessionId: 'replacement', cell: f.rt.metadata.cell(f.cell.id), cells: [{ cell: f.cell, role: 'queen' }] }, { text: 'Done.', reply_to: list[0].id });
  assert.equal(awaitingQueen(f.rt.metadata.read().conversation[f.cell.id][0]), false);
});

test('no queen retains the message; recovery delivers it once to a later queen and interrupted delivery joins missed-input recovery', async t => {
  const f = fixture(t);
  const { schedule_id } = await f.create();
  f.rt.metadata.mutate(d => { d.cells[f.cell.id].queenSessionId = null; });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  assert.equal(f.sent.length, 0);
  f.rt.metadata.mutate(d => { d.cells[f.cell.id].queenSessionId = 'later'; });
  await runRoutines(f.rt, f.host, 0);
  assert.equal(f.sent[0].id, 'later');
  await runRoutines(f.rt, f.host, 0);
  assert.equal(f.sent.length, 1);
  f.rt.metadata.mutate(d => { d.conversation[f.cell.id][0].delivery.state = 'pending'; });
  await runRoutines(f.rt, f.host, 0);
  assert.equal(f.rt.metadata.read().conversation[f.cell.id][0].delivery.state, 'pending', 'a delivery from the current runtime is left alone');
  f.rt.metadata = new MetadataStore({ file: f.file });
  await runRoutines(f.rt, f.host, 0);
  assert.equal(missedInput(f.rt.metadata.read(), f.rt.metadata.cell(f.cell.id)).length, 1);
  assert.equal(f.sent.length, 1);
});

test('pause, resume, run now and delete retain history; disabled, retired and captured hives never fire', async t => {
  const f = fixture(t);
  const { schedule_id } = await f.create();
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'pause' });
  await runRoutines(f.rt, f.host, Date.now() + 86400000);
  assert.equal(f.sent.length, 0);
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  assert.equal(routineState(f.rt, f.rt.metadata.read().routines[schedule_id]).nextRunAt, null);
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'resume' });
  for (const patch of [{ enabled: false }, { snapshot: {} }, { retired: {} }]) {
    f.rt.metadata.mutate(d => { Object.assign(d.cells[f.cell.id], patch); });
    await runRoutines(f.rt, f.host, Date.now() + 86400000);
    f.rt.metadata.mutate(d => { Object.assign(d.cells[f.cell.id], { enabled: true }); delete d.cells[f.cell.id].snapshot; delete d.cells[f.cell.id].retired; });
  }
  assert.equal(f.sent.length, 1);
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'delete' });
  await runRoutines(f.rt, f.host, Date.now() + 86400000);
  assert.equal(f.sent.length, 1);
  assert.equal(f.rt.metadata.read().routines[schedule_id], undefined);
  assert.equal(f.rt.metadata.read().conversation[f.cell.id].length, 1);
});

test('schedule actions enforce hive ownership and queen authority', async t => {
  const f = fixture(t);
  const { schedule_id } = await f.create();
  await assert.rejects(setRoutine(f.rt, f.host, { ...f.actor, role: 'worker', sessionId: 'worker' }, { schedule_id, action: 'pause' }), /queen/i);
  f.rt.metadata.mutate(d => { d.cells.other = { ...f.cell, id: 'other' }; });
  await assert.rejects(setRoutine(f.rt, f.host, { ...f.actor, cell: f.rt.metadata.cell('other') }, { schedule_id, action: 'delete' }), /schedule/i);
  assert.equal(f.rt.metadata.read().routines[schedule_id].enabled, true);
});

test('renaming or editing a message keeps the due occurrence, and pause/resume are idempotent', async t => {
  const f = fixture(t);
  const { schedule_id } = await f.create();
  const due = Date.parse('2026-11-16T09:00:00Z');
  f.rt.metadata.mutate(d => { d.routines[schedule_id].nextRunAt = due; });
  await f.rt.snapshots.refresh();
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'update', schedule: { name: 'Renamed', message: 'New prompt' } });
  assert.equal(routineState(f.rt, f.rt.metadata.read().routines[schedule_id]).nextRunAt, due);
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'resume' });
  assert.equal(routineState(f.rt, f.rt.metadata.read().routines[schedule_id]).nextRunAt, due);
  await runRoutines(f.rt, f.host, Date.parse('2026-11-18T12:00:00Z'));
  assert.match(f.sent[0].text, /Scheduled: Renamed\n\nNew prompt/);
});

test('legacy operational state and absent routine fields are ignored safely', async t => {
  const f = fixture(t);
  f.rt.metadata.mutate(d => { d.routines.old = { cellId: f.cell.id, revision: 'legacy', nextRunAt: 0 }; d.routines.bad = null; });
  await runRoutines(f.rt, f.host, Date.now());
  assert.equal(f.sent.length, 0);
  assert.equal(f.errors.length, 0);
});

test('one failed queued-message recovery leaves it retryable and still recovers the next message', async t => {
  const f = fixture(t);
  const { schedule_id } = await f.create();
  f.rt.metadata.mutate(d => { d.cells[f.cell.id].queenSessionId = null; });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  const firstId = f.rt.metadata.read().conversation[f.cell.id][0].id;
  f.rt.metadata.mutate(d => { d.cells[f.cell.id].queenSessionId = 'later'; });
  const mutate = f.rt.metadata.mutate.bind(f.rt.metadata);
  let failOnce = true;
  f.rt.metadata.mutate = fn => mutate(d => {
    const out = fn(d);
    if (failOnce && d.conversation[f.cell.id].find(m => m.id === firstId).delivery.attempts.length) {
      failOnce = false;
      throw new Error('Temporary receipt failure.');
    }
    return out;
  });
  await runRoutines(f.rt, f.host, 0);
  assert.equal(f.sent.length, 1);
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0], /Temporary receipt failure/);
  assert.equal(f.rt.metadata.read().conversation[f.cell.id][0].delivery.attempts.length, 0);
  await runRoutines(f.rt, f.host, 0);
  assert.equal(f.sent.length, 2);
  assert.ok(f.rt.metadata.read().conversation[f.cell.id].every(m => m.delivery.state === 'delivered'));
});

test('schedules keep working while the work graph is unavailable', async t => {
  const f = fixture(t);
  f.rt.beads.status.state = 'unavailable';
  f.rt.snapshots.hierarchyCurrent = false;
  f.rt.snapshots.refresh = () => { throw new Error('Work graph should not be read.'); };
  const { schedule_id } = await f.create();
  f.rt.metadata.mutate(d => { d.routines[schedule_id].nextRunAt = 1; });
  await runRoutines(f.rt, f.host, 2);
  assert.equal(f.sent.length, 1);
  assert.equal(f.errors.length, 0);
});

test('a failed atomic fire leaves it due and does not starve another schedule or hive', async t => {
  const f = fixture(t);
  const first = await f.create();
  const second = await f.create({ name: 'Second' });
  f.rt.metadata.mutate(d => {
    for (const id of [first.schedule_id, second.schedule_id]) d.routines[id].nextRunAt = 1;
    d.cells.other = { ...f.cell, id: 'other' };
  });
  await setRoutine(f.rt, f.host, { ...f.actor, cell: f.rt.metadata.cell('other') }, { action: 'create', schedule: config });
  f.rt.metadata.mutate(d => { Object.values(d.routines).find(r => r.cellId === 'other').nextRunAt = 1; });
  const mutate = f.rt.metadata.mutate.bind(f.rt.metadata);
  let failOnce = true;
  f.rt.metadata.mutate = fn => mutate(d => {
    fn(d);
    if (failOnce && d.routines[first.schedule_id].lastRunAt) {
      failOnce = false;
      throw new Error('Temporary write failure.');
    }
  });
  await runRoutines(f.rt, f.host, 2);
  assert.equal(f.sent.length, 2);
  assert.equal(f.rt.metadata.read().routines[first.schedule_id].nextRunAt, 1);
  assert.equal(f.rt.metadata.read().conversation[f.cell.id].length, 1);
  assert.equal(f.rt.metadata.read().conversation.other.length, 1);
  assert.match(f.errors[0], /Temporary write failure/);
  await runRoutines(f.rt, f.host, 2);
  assert.equal(f.sent.length, 3);
});

test('deleting a schedule preserves its topic and already queued prompt recovery', async t => {
  const f = fixture(t);
  const { schedule_id, schedule } = await f.create();
  f.rt.metadata.mutate(d => { d.cells[f.cell.id].queenSessionId = null; });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'delete' });
  assert.ok(f.rt.metadata.read().threads[f.cell.id][schedule.threadId]);
  f.rt.metadata.mutate(d => { d.cells[f.cell.id].queenSessionId = 'later'; });
  await runRoutines(f.rt, f.host, Date.now());
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].id, 'later');
  assert.equal(f.rt.metadata.read().routines[schedule_id], undefined);
});

test('projection exposes each hive schedules with their topic identity and never adds map items', async t => {
  const f = fixture(t);
  const { schedule_id, schedule } = await f.create();
  f.rt.metadata.mutate(d => { d.cells.other = { ...f.cell, id: 'other', rootBeadId: null }; });
  f.rt.paths = {};
  const graph = projectForGraph({ runtime: f.rt, snapshot: f.rt.snapshots.current });
  assert.deepEqual(graph.cells[f.cell.id].schedules.map(r => r.id), [schedule_id]);
  assert.deepEqual(graph.cells.other.schedules, []);
  assert.equal(graph.cells[f.cell.id].threads[0].scheduleId, schedule_id);
  assert.equal(graph.cells[f.cell.id].threads[0].id, schedule.threadId);
  assert.deepEqual(Object.keys(graph.beads), ['root']);
});

test('scheduled input keeps landing in its own routine topic while posts need a destination', async t => {
  const f = fixture(t);
  const { schedule_id } = await f.create();
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  const topic = f.rt.metadata.read().routines[schedule_id].threadId;
  const list = f.rt.metadata.read().conversation[f.cell.id];
  assert.equal(list.length, 1);
  assert.equal(list[0].threadId, topic);
  const queen = { role: 'queen', sessionId: 'queen', cell: f.rt.metadata.cell(f.cell.id), cells: [{ cell: f.cell, role: 'queen' }] };
  await assert.rejects(publish(f.rt, queen, { text: 'Done.' }), /No destination given/);
  await publish(f.rt, queen, { text: 'Done.', reply_to: list[0].id });
  assert.equal(awaitingQueen(f.rt.metadata.read().conversation[f.cell.id][0]), false);
});

const HUMAN_TOPIC = 'thr_aaaaaaaaaaaa';
function humanTopic(f, id = HUMAN_TOPIC, patch = {}) {
  f.rt.metadata.mutate(d => {
    d.threads[f.cell.id] ||= {};
    d.threads[f.cell.id][id] = { id, cellId: f.cell.id, title: 'Weekly planning', titleBy: 'hive', beadId: null, createdAt: 1, createdBy: 'human', lastAt: 1, lastMessageId: null, count: 0, earlierRemoved: false, origin: 'human', ...patch };
  });
  return id;
}
const queenOf = f => ({ role: 'queen', sessionId: 'queen', cell: f.rt.metadata.cell(f.cell.id), cells: [{ cell: f.cell, role: 'queen' }] });

test('a schedule can post into an existing topic without renaming, owning or anchoring it', async t => {
  const f = fixture(t);
  const topic = humanTopic(f);
  const { schedule_id, schedule } = await f.create({ targetThreadId: topic });
  assert.equal(schedule.threadId, topic);
  assert.equal(schedule.targetThreadId, topic);
  assert.equal(schedule.topicTitle, 'Weekly planning');
  assert.deepEqual(Object.keys(f.rt.metadata.read().threads[f.cell.id]), [topic], 'no own topic is created');
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'update', schedule: { name: 'Renamed' } });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  const doc = f.rt.metadata.read();
  const t0 = doc.threads[f.cell.id][topic];
  assert.equal(t0.title, 'Weekly planning');
  assert.equal(t0.scheduleId, undefined);
  assert.equal(t0.count, 2);
  assert.deepEqual(doc.conversation[f.cell.id].map(m => [m.threadId, m.n]), [[topic, 1], [topic, 2]]);
  assert.equal(f.sent.length, 2);
  f.raws.item = { id: 'item', title: 'Item', status: 'open', metadata: {}, dependencies: [{ type: 'parent-child', issue_id: 'item', depends_on_id: 'root' }] };
  await f.rt.snapshots.refresh();
  await updateThread(f.rt, queenOf(f), { thread_id: topic, bead_id: 'item' });
  assert.equal(f.rt.metadata.read().threads[f.cell.id][topic].beadId, 'item');
  await publish(f.rt, queenOf(f), { text: 'Done.', reply_to: doc.conversation[f.cell.id][1].id });
  assert.equal(awaitingQueen(f.rt.metadata.read().conversation[f.cell.id][1]), false);
});

test('the queen tool field thread_id sets and clears the destination, reusing the schedule own topic', async t => {
  const f = fixture(t);
  const topic = humanTopic(f);
  const queen = queenOf(f);
  const made = await setRoutine(f.rt, f.host, queen, { action: 'create', schedule: { ...config, name: 'Made by queen', thread_id: topic } });
  assert.equal(made.schedule.threadId, topic);
  assert.equal(made.schedule.targetThreadId, topic);
  assert.equal(made.schedule.topicTitle, 'Weekly planning');
  await setRoutine(f.rt, f.host, queen, { schedule_id: made.schedule_id, action: 'run-now' });
  assert.equal(f.rt.metadata.read().conversation[f.cell.id][0].threadId, topic);
  const { schedule_id, schedule } = await f.create();
  const own = schedule.threadId;
  let out = await setRoutine(f.rt, f.host, queen, { schedule_id, schedule: { thread_id: topic } });
  assert.equal(out.schedule.threadId, topic);
  out = await setRoutine(f.rt, f.host, queen, { schedule_id, schedule: { name: 'Still there' } });
  assert.equal(out.schedule.threadId, topic, 'omitting thread_id keeps the destination');
  out = await setRoutine(f.rt, f.host, queen, { schedule_id, schedule: { thread_id: null } });
  assert.equal(out.schedule.threadId, own);
  assert.equal(out.schedule.targetThreadId, null);
  out = await setRoutine(f.rt, f.host, queen, { schedule_id, schedule: { thread_id: own } });
  assert.equal(out.schedule.targetThreadId, null, 'choosing its own topic is the default');
  const threads = f.rt.metadata.read().threads[f.cell.id];
  assert.equal(threads[topic].scheduleId, undefined);
  assert.equal(threads[topic].title, 'Weekly planning');
  assert.equal(threads[own].title, 'Scheduled: Still there');
});

test('unknown, hidden, other-hive and other-schedule topics are refused', async t => {
  const f = fixture(t);
  const hidden = humanTopic(f, 'thr_bbbbbbbbbbbb', { origin: 'request', titleBy: 'req' });
  const other = await f.create({ name: 'Other' });
  f.rt.metadata.mutate(d => { d.cells.other = { ...f.cell, id: 'other' }; d.threads.other = { thr_cccccccccccc: { id: 'thr_cccccccccccc', cellId: 'other', title: 'Elsewhere', titleBy: 'hive', origin: 'human', count: 0 } }; });
  for (const [target, pattern] of [['thr_dddddddddddd', /Unknown topic/], [hidden, /not visible/], ['thr_cccccccccccc', /Unknown topic/], [other.schedule.threadId, /another schedule/]]) {
    await assert.rejects(f.create({ targetThreadId: target }), pattern);
  }
  assert.equal(Object.keys(f.rt.metadata.read().routines).length, 1);
});

test('an unavailable chosen topic falls back visibly to the own topic; deleting the schedule leaves the chosen topic', async t => {
  const f = fixture(t);
  const topic = humanTopic(f);
  const { schedule_id } = await f.create({ targetThreadId: topic });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'pause' });
  f.rt.metadata.mutate(d => { d.threads[f.cell.id][topic].origin = 'request'; });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  let state = routineState(f.rt, f.rt.metadata.read().routines[schedule_id]);
  assert.equal(state.targetThreadId, null);
  assert.equal(state.topicUnavailable.threadId, topic);
  assert.equal(state.topicUnavailable.title, null, 'a hidden topic title is not kept');
  assert.notEqual(state.threadId, topic);
  assert.equal(f.rt.metadata.read().conversation[f.cell.id][0].threadId, state.threadId);
  assert.equal(f.rt.metadata.read().threads[f.cell.id][topic].count, 0, 'nothing leaks into the hidden topic');
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'update', schedule: { message: 'Seen it.' } });
  assert.equal(f.rt.metadata.read().routines[schedule_id].topicUnavailable, undefined);
  f.rt.metadata.mutate(d => { d.threads[f.cell.id][topic].origin = 'human'; });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'update', schedule: { targetThreadId: topic } });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'delete' });
  const after = f.rt.metadata.read();
  assert.equal(after.threads[f.cell.id][topic].title, 'Weekly planning');
  assert.equal(after.conversation[f.cell.id].filter(m => m.threadId === topic).length, 1);
});

test('a chosen topic that disappears is replaced at fire time, and a stale target does not block pause', async t => {
  const f = fixture(t);
  const topic = humanTopic(f);
  const { schedule_id } = await f.create({ targetThreadId: topic });
  f.rt.metadata.mutate(d => { delete d.threads[f.cell.id][topic]; });
  const paused = await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'pause' });
  assert.equal(paused.schedule.topicUnavailable.threadId, topic);
  assert.equal(paused.schedule.topicUnavailable.title, null);
  assert.equal(paused.schedule.targetThreadId, null);
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  assert.equal(f.sent.length, 1);
});

test('schedule state shows only the human-visible title of a chosen request topic', async t => {
  const f = fixture(t);
  const topic = humanTopic(f, 'thr_cccccccccccc', { origin: 'request', publicHistory: true, title: 'PRIVATE QUEEN TITLE', titleBy: 'queen', titleScopeId: 'unavailable' });
  const { schedule_id, schedule } = await f.create({ targetThreadId: topic });
  assert.notEqual(schedule.topicTitle, 'PRIVATE QUEEN TITLE');
  const queen = queenOf(f);
  const out = await setRoutine(f.rt, f.host, queen, { schedule_id, action: 'pause' });
  assert.notEqual(out.schedule.topicTitle, 'PRIVATE QUEEN TITLE');
  f.rt.paths = {};
  const graph = projectForGraph({ runtime: f.rt, snapshot: f.rt.snapshots.current });
  assert.ok(!JSON.stringify(graph.cells[f.cell.id].schedules).includes('PRIVATE QUEEN TITLE'));
  f.rt.metadata.mutate(d => { d.threads[f.cell.id][topic].publicHistory = false; });
  await setRoutine(f.rt, f.host, f.actor, { schedule_id, action: 'run-now' });
  assert.ok(!JSON.stringify(f.rt.metadata.read().routines[schedule_id]).includes('PRIVATE QUEEN TITLE'));
});
