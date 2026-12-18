import test from 'node:test';
import assert from 'node:assert/strict';
import client from './client.js';
import { cellMetrics } from './cell-metrics.js';

function badge() {
  let view, current;
  client.register({ api: { state: () => ({ hive: current?.hive }) }, register(slot, contribution) { if (slot === 'view') view = contribution; } });
  return graph => { current = graph; return view.badge(graph); };
}

function fixture() {
  const request = id => ({ id, beadId: 'root', audience: 'human', state: 'open' });
  const live = { id: 'live', taskId: 'task', enabled: true, rootBeadId: 'root', queenSessionId: 'queen', requests: { r: request('r'), private: { ...request('private'), audience: 'queen' } }, bindings: [{ sessionId: 'worker', beadId: 'root' }], pullRequests: [{ url: 'https://github.com/example/repo/pull/1', state: 'OPEN', headSha: 'a'.repeat(40), stateCheckedAt: Date.now(), isDraft: false, checks: 'green', beadIds: ['root'], humanAttention: { headSha: 'a'.repeat(40), state: 'ready' } }] };
  const off = { id: 'off', enabled: false, rootBeadId: 'root', requests: { o: request('o') }, bindings: [{ sessionId: 'off-worker', beadId: 'root' }] };
  const captured = { id: 'captured', rootBeadId: 'root', snapshot: {}, requestCounts: { human: 2 } };
  const retired = { ...live, id: 'retired', retired: { outcome: 'done' } };
  return { hive: { requestCount: 99, beads: { root: { id: 'root', status: 'in_progress' } }, cells: { live, off, captured, retired } }, sessions: [{ sessionId: 'queen', status: 'needs-you' }, { sessionId: 'worker', status: 'needs-you' }, { sessionId: 'off-worker', status: 'needs-you' }] };
}

function tileTotal(graph) {
  return Object.values(graph.hive.cells).reduce((total, cell) => total + cellMetrics({ hive: graph.hive, graph }, cell).needs, 0);
}

test('navigation badge sums tile needs across live, off, captured and retired hives', () => {
  const count = badge(), graph = fixture();
  assert.equal(tileTotal(graph), 7);
  assert.equal(count(graph), tileTotal(graph));
});

test('navigation badge follows request, worker input and PR graph changes', () => {
  const count = badge(), graph = fixture();
  const initial = tileTotal(graph);
  Object.assign(graph.hive.cells.live.requests.r, { state: 'answered', delivery: { state: 'delivered' } });
  graph.sessions[1].status = 'working';
  graph.hive.cells.live.pullRequests[0].state = 'MERGED';
  assert.equal(tileTotal(graph), initial - 3);
  assert.equal(count(graph), tileTotal(graph));
  graph.hive.cells.live.requests.r.state = 'open';
  graph.sessions[1].status = 'needs-you';
  graph.hive.cells.live.pullRequests[0].state = 'OPEN';
  assert.equal(count(graph), initial);
});

test('navigation badge handles absent or corrupt Hive metadata', () => {
  const count = badge();
  assert.equal(count(undefined), 0);
  assert.equal(count({ hive: { requestCount: 9 } }), 0);
  assert.equal(count({ ...fixture(), hive: { ...fixture().hive, metadataError: 'Corrupt metadata' } }), 0);
});

for (const archived of [{ archived: true }, { archivedAt: '2026-01-01' }]) {
  test(`navigation badge excludes archived-task tiles (${Object.keys(archived)[0]}) but keeps occupied and captured hives`, () => {
    const count = badge(), graph = fixture();
    const cell = graph.hive.cells.live;
    graph.hive.cells = { live: cell };
    graph.tasks = { tasks: [{ id: cell.taskId, ...archived }] };
    assert.equal(count(graph), 0);
    cell.occupiedCount = 1;
    assert.equal(count(graph), 4);
    cell.occupiedCount = 0;
    cell.snapshot = {};
    cell.requestCounts = { human: 2 };
    assert.equal(count(graph), 2);
  });
}

test('navigation badge follows task visibility changes and missing task records', () => {
  const count = badge(), graph = fixture();
  const cell = graph.hive.cells.live;
  graph.hive.cells = { live: cell };
  graph.tasks = { tasks: [{ id: cell.taskId }] };
  assert.equal(count(graph), 4);
  graph.tasks.tasks[0].archived = true;
  assert.equal(count(graph), 0);
  graph.tasks.tasks = [];
  assert.equal(count(graph), 0);
  delete graph.tasks;
  assert.equal(count(graph), 4);
});

test('navigation badge drops an answer waiting for pickup and tiles count it separately', () => {
  const count = badge(), graph = fixture();
  const cell = graph.hive.cells.live, r = cell.requests.r;
  graph.hive.cells = { live: cell };
  const initial = count(graph);
  assert.equal(cellMetrics({ hive: graph.hive, graph }, cell).pickup, 0);
  Object.assign(r, { state: 'answered', requesterSessionId: 'queen', delivery: { state: 'pending' } });
  assert.equal(count(graph), initial - 1);
  assert.equal(cellMetrics({ hive: graph.hive, graph }, cell).pickup, 1);
  assert.equal(cellMetrics({ hive: graph.hive, graph }, cell).pickupTooltip, '1 answered: waiting for the queen to pick up');
  r.delivery.state = 'delivered';
  assert.equal(count(graph), initial - 1);
  assert.equal(cellMetrics({ hive: graph.hive, graph }, cell).pickup, 0);
  r.delivery.state = 'failed';
  assert.equal(count(graph), initial);
  assert.equal(cellMetrics({ hive: graph.hive, graph }, cell).pickup, 0);
});

test('captured hives show the pickup count recorded at capture', () => {
  const graph = fixture(), cell = graph.hive.cells.captured;
  cell.requestCounts = { human: 0, pickup: 2 };
  const metrics = cellMetrics({ hive: graph.hive, graph }, cell);
  assert.deepEqual([metrics.needs, metrics.pickup, metrics.pickupTooltip], [0, 2, '2 answered: waiting to be picked up']);
});
