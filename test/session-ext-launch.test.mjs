import test from 'node:test';
import assert from 'node:assert/strict';
import { pickupFixture } from './helpers/pickup.mjs';
import { configHandlers } from '../server/handlers.js';
import { onBeforeDispatch } from '../server/sessions.js';
import { handoffQueen } from '../server/queen-handoff.js';
import { spawnWorker } from '../server/workers.js';
import { requestReview } from '../server/reviews.js';
import * as pickup from '../server/pickup.js';

const PERSONAL = { logins: { login: 'personal' }, other: { flag: true } };
const handle = async (f, type, msg) => { let out; await configHandlers.find(h => h.type === type).handler(msg, f.host, r => { out = r; }); return out; };

function fixture() {
  const f = pickupFixture();
  f.catalog.push({ id: 'codex', available: true, models: [{ value: 'gpt-6.1-sol', resolved: 'gpt-6.1-sol', efforts: ['medium'] }], efforts: [{ value: 'medium' }], capabilities: {} });
  f.rt.metadata.mutate(d => { d.cells.cell.queens = [{ sessionId: 'queen', from: 1, to: null, via: 'launched' }]; });
  f.rt.metadata.cellForTask = id => Object.values(f.doc().cells).find(c => c.taskId === id) || null;
  f.rt.beads.createMany = async () => ({ ids: { root: 'root2' } });
  f.host.tasks.create = ({ name }) => ({ id: 'task2', name });
  f.queenSpawns = [];
  const workerSpawn = f.host.sessions.spawn;
  f.host.sessions.spawn = async (opts) => {
    if (!opts.ext?.hive?.launchId) return workerSpawn(opts);
    f.queenSpawns.push(opts);
    const sessionId = `queen-${f.queenSpawns.length}`;
    f.board.set(sessionId, { sessionId, taskId: opts.taskId, status: 'working' });
    onBeforeDispatch({ sessionId, ext: opts.ext.hive, host: f.host });
    return { sessionId };
  };
  return f;
}

function storePersonal(f) {
  f.rt.metadata.mutate(d => { d.cells.cell.sessionExt = structuredClone(PERSONAL); });
}

test('a new hive stores the launch dialog\'s extension settings and its queen gets them', async () => {
  const f = fixture();
  const out = await handle(f, 'hive-cell-create', { name: 'Personal hive', queen: { agent: 'codex', ext: { ...PERSONAL, hive: { launchId: 'forged' } } } });
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(f.doc().cells[out.cellId].sessionExt, PERSONAL);
  const call = f.queenSpawns[0];
  assert.deepEqual(call.ext, { ...PERSONAL, hive: { launchId: out.launch.launchId } });
  assert.equal(call.agent, 'codex');
});

test('malformed extension settings on a new hive fail before any task is created', async () => {
  const f = fixture();
  let created = 0;
  f.host.tasks.create = () => { created++; return { id: 'task2' }; };
  const out = await handle(f, 'hive-cell-create', { name: 'Bad', queen: { ext: { logins: 'personal' } } });
  assert.equal(out.ok, false);
  assert.match(out.error, /logins/);
  assert.equal(created, 0);
  assert.equal(f.queenSpawns.length, 0);
});

test('adding an existing task passes the extension settings to its queen', async () => {
  const f = fixture();
  f.rt.metadata.mutate(d => { d.cells.cell.queenSessionId = null; });
  const out = await handle(f, 'hive-cell-adopt', { taskId: 'task', queen: { ext: PERSONAL } });
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(f.doc().cells.cell.sessionExt, PERSONAL);
  assert.deepEqual(f.queenSpawns[0].ext.logins, PERSONAL.logins);
  assert.ok(f.queenSpawns[0].ext.hive.launchId);
});

test('a queen launched from the hive replaces the stored settings; one sent without ext keeps them', async () => {
  const f = fixture();
  storePersonal(f);
  let out = await handle(f, 'hive-queen-launch', { cellId: 'cell' });
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(f.queenSpawns[0].ext, { ...PERSONAL, hive: { launchId: out.launchId } });
  f.rt.metadata.mutate(d => { d.launches[out.launchId].state = 'launched'; });
  out = await handle(f, 'hive-queen-launch', { cellId: 'cell', ext: { logins: { login: null } } });
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(f.doc().cells.cell.sessionExt, { logins: { login: null } });
  assert.deepEqual(f.queenSpawns[1].ext, { logins: { login: null }, hive: { launchId: out.launchId } });
});

test('malformed extension settings on a queen launch change nothing', async () => {
  const f = fixture();
  storePersonal(f);
  const before = structuredClone(f.doc());
  const out = await handle(f, 'hive-queen-launch', { cellId: 'cell', ext: { logins: ['personal'] } });
  assert.equal(out.ok, false);
  assert.deepEqual(f.doc(), before);
  assert.equal(f.queenSpawns.length, 0);
});

test('a successor queen from a handoff inherits the hive\'s stored settings', async () => {
  const f = fixture();
  storePersonal(f);
  const out = await handoffQueen(f.rt, f.host, f.actor(), { summary: 'Carry on', agent: 'codex' });
  assert.deepEqual(f.queenSpawns[0].ext, { ...PERSONAL, hive: { launchId: out.launch_id } });
  assert.equal(f.queenSpawns[0].agent, 'codex');
});

test('workers, helpers and reviewers carry the stored settings beside Hive\'s own ext', async () => {
  const f = fixture();
  f.rt.metadata.mutate(d => { d.cells.cell.sessionExt = { ...structuredClone(PERSONAL), hive: { workerLaunchId: 'forged' } }; });
  const worker = await spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build', agent: 'codex', model: 'gpt-6.1-sol' });
  const built = f.spawned.at(-1);
  assert.deepEqual(built.ext, { ...PERSONAL, hive: { workerLaunchId: worker.launch_id, beadId: 'a' } });
  assert.equal(built.agent, 'codex');
  assert.equal(built.model, 'gpt-6.1-sol');
  f.board.get(worker.session_id).agent = 'codex';
  await spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'advise', agent: 'codex' }, { role: 'investigator' });
  assert.deepEqual(f.spawned.at(-1).ext.logins, PERSONAL.logins);
  assert.equal(f.spawned.at(-1).ext.hive.beadId, 'a');
  await requestReview(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'review', commit: 'abc123' });
  const review = f.spawned.at(-1);
  assert.deepEqual(review.ext.logins, PERSONAL.logins);
  assert.deepEqual(review.ext.other, PERSONAL.other);
  assert.ok(review.ext.hive.reviewId);
  assert.notEqual(review.ext.hive.workerLaunchId, 'forged');
});

test('automatic pickups carry the stored settings', async () => {
  const f = fixture();
  storePersonal(f);
  await pickup.setPickup(f.rt, f.host, f.actor(), { bead_id: 'a', ready: true, profile: f.profile });
  await pickup.createPickupDispatcher({ runtime: f.rt, host: f.host, now: f.now }).run();
  assert.equal(f.spawned.length, 1);
  assert.deepEqual(f.spawned[0].ext.logins, PERSONAL.logins);
  assert.equal(f.spawned[0].ext.hive.beadId, 'a');
  assert.equal(f.spawned[0].agent, f.profile.agent);
  assert.equal(f.spawned[0].model, f.profile.model);
});

test('a hive without stored settings launches exactly as before', async () => {
  const f = fixture();
  const worker = await spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', intent: 'build' });
  assert.deepEqual(f.spawned[0].ext, { hive: { workerLaunchId: worker.launch_id, beadId: 'a' } });
});
