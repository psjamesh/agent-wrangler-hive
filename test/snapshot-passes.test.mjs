import test from 'node:test';
import assert from 'node:assert/strict';
import { createSnapshotCache } from '../server/snapshots.js';
import { flush } from './helpers/fake-timers.mjs';

function gatedBeads() {
  const gates = [];
  const beads = {
    status: { state: 'ready' },
    hierarchy: { generation: 0, writing: false },
    probe: async () => beads.status,
    loadSnapshot: () => new Promise((resolve, reject) => gates.push({ resolve: () => resolve({ beads: { [`p${gates.length}`]: {} }, edges: [] }), reject })),
  };
  return { beads, gates };
}

test('each snapshot caller waits only for its own pass while refreshes keep arriving', async () => {
  const { beads, gates } = gatedBeads();
  const cache = createSnapshotCache({ beads });
  const order = [];
  const first = cache.refresh().then(() => order.push('first'));
  await flush();
  assert.equal(gates.length, 1);
  const second = cache.refresh().then(() => order.push('second'));
  const alsoSecond = cache.refresh().then(() => order.push('alsoSecond'));
  gates[0].resolve();
  await first;
  await flush();
  assert.deepEqual(order, ['first']);
  assert.equal(gates.length, 2, 'one more pass serves every caller that arrived during the first');
  let stop = false;
  const continuous = (async () => {
    while (!stop) {
      cache.refresh();
      await flush(1);
    }
  })();
  gates[1].resolve();
  await second;
  await alsoSecond;
  assert.deepEqual(order, ['first', 'second', 'alsoSecond']);
  const late = cache.refresh();
  for (let i = 2; i < 6; i += 1) {
    await flush();
    gates[i]?.resolve();
  }
  const result = await late;
  assert.ok(result.loadedAt);
  stop = true;
  await continuous;
  for (const g of gates) g.resolve();
});

test('a failed pass rejects only its own callers and later callers get a fresh pass', async () => {
  const { beads, gates } = gatedBeads();
  beads.probe = async () => { throw new Error('runtime stopped'); };
  beads.status = { state: 'unknown' };
  const cache = createSnapshotCache({ beads });
  await assert.rejects(cache.refresh(), /runtime stopped/);
  beads.status = { state: 'ready' };
  const next = cache.refresh();
  await flush();
  gates[0].resolve();
  assert.ok((await next).loadedAt);
});

test('hierarchy currency still requires a pass that started after the last hierarchy write', async () => {
  const { beads, gates } = gatedBeads();
  const cache = createSnapshotCache({ beads });
  const pass = cache.refresh();
  await flush();
  beads.hierarchy.generation += 2;
  gates[0].resolve();
  await pass;
  assert.equal(cache.hierarchyCurrent, false);
  const again = cache.refresh();
  await flush();
  gates[1].resolve();
  await again;
  assert.equal(cache.hierarchyCurrent, true);
});

test('callers are released when the runtime stops mid-pass', async () => {
  const { beads, gates } = gatedBeads();
  let current = true;
  const cache = createSnapshotCache({ beads, isCurrent: () => current });
  const a = cache.refresh();
  await flush();
  const b = cache.refresh();
  current = false;
  gates[0].resolve();
  await a;
  await b;
  assert.equal(gates.length, 1);
});

test('ensureFresh reuses a snapshot until a Hive write job or hierarchy change starts', async () => {
  const { beads, gates } = gatedBeads();
  beads.writeJobs = 0;
  const cache = createSnapshotCache({ beads });
  const first = cache.ensureFresh();
  await flush();
  assert.equal(gates.length, 1, 'an empty cache reads once');
  gates[0].resolve();
  await first;
  await cache.ensureFresh();
  await cache.ensureFresh();
  assert.equal(gates.length, 1, 'nothing changed, so no further read');
  beads.writeJobs = 1;
  const afterWrite = cache.ensureFresh();
  await flush();
  assert.equal(gates.length, 2, 'a write job makes the snapshot stale');
  gates[1].resolve();
  await afterWrite;
  beads.hierarchy = { generation: 1, writing: false };
  const afterHierarchy = cache.ensureFresh();
  await flush();
  assert.equal(gates.length, 3, 'a hierarchy change makes the snapshot stale');
  gates[2].resolve();
  await afterHierarchy;
});

test('ensureFresh joins a running refresh instead of starting another when no write followed it', async () => {
  const { beads, gates } = gatedBeads();
  beads.writeJobs = 3;
  const cache = createSnapshotCache({ beads });
  cache.invalidate();
  await flush();
  const joined = cache.ensureFresh();
  gates[0].resolve();
  await joined;
  assert.equal(gates.length, 1);
});

test('ensureFresh always reads when the adapter has no write counter', async () => {
  const { beads, gates } = gatedBeads();
  const cache = createSnapshotCache({ beads });
  const first = cache.ensureFresh();
  await flush();
  gates[0].resolve();
  await first;
  const second = cache.ensureFresh();
  await flush();
  assert.equal(gates.length, 2);
  gates[1].resolve();
  await second;
});

test('a refresh whose only waiters withdraw stops its read and leaves the snapshot unchanged', async () => {
  const signals = [];
  const beads = {
    status: { state: 'ready' },
    hierarchy: { generation: 0, writing: false },
    probe: async () => beads.status,
    loadSnapshot: (opts) => new Promise((resolve, reject) => {
      signals.push(opts?.signal);
      opts?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { cancelled: true })));
    }),
  };
  const cache = createSnapshotCache({ beads });
  const before = cache.current;
  const controller = new AbortController();
  const waiting = cache.refresh({ signal: controller.signal }).catch((err) => err);
  await flush();
  controller.abort();
  assert.ok((await waiting) instanceof Error);
  await flush();
  assert.equal(signals[0].aborted, true);
  assert.equal(cache.current.error, before.error);
  assert.equal(cache.current.revision, before.revision);
});

test('a refresh shared with a caller that has no signal keeps running when one waiter withdraws', async () => {
  const { beads, gates } = gatedBeads();
  const seen = [];
  const load = beads.loadSnapshot;
  beads.loadSnapshot = (opts) => { seen.push(opts?.signal); return load(opts); };
  const cache = createSnapshotCache({ beads });
  cache.invalidate();
  await flush();
  const controller = new AbortController();
  const withdrawn = cache.refresh({ signal: controller.signal }).catch((err) => err);
  const kept = cache.refresh();
  gates[0].resolve();
  await flush();
  assert.equal(gates.length, 2, 'both callers share the second pass');
  controller.abort();
  assert.ok((await withdrawn) instanceof Error);
  assert.equal(seen[1].aborted, false);
  gates[1].resolve();
  await kept;
  assert.equal(gates.length, 2);
});

test('ensureFresh passes its signal to the refresh it starts', async () => {
  const signals = [];
  const beads = {
    status: { state: 'ready' },
    hierarchy: { generation: 0, writing: false },
    writeJobs: 0,
    probe: async () => beads.status,
    loadSnapshot: (opts) => new Promise((resolve, reject) => {
      signals.push(opts?.signal);
      opts?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { cancelled: true })));
    }),
  };
  const cache = createSnapshotCache({ beads });
  const controller = new AbortController();
  const waiting = cache.ensureFresh({ signal: controller.signal }).catch((err) => err);
  await flush();
  controller.abort();
  assert.ok((await waiting) instanceof Error);
  assert.equal(signals[0].aborted, true);
});

test('ensureFresh rereads a snapshot older than its reuse limit so outside changes surface', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const { beads, gates } = gatedBeads();
  beads.writeJobs = 0;
  const cache = createSnapshotCache({ beads });
  const first = cache.ensureFresh();
  await flush();
  gates[0].resolve();
  await first;
  t.mock.timers.tick(14000);
  await cache.ensureFresh();
  assert.equal(gates.length, 1);
  t.mock.timers.tick(2000);
  const aged = cache.ensureFresh();
  await flush();
  assert.equal(gates.length, 2);
  gates[1].resolve();
  await aged;
});
