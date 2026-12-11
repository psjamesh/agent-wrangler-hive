import { schema } from './helpers/host-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MetadataStore } from '../server/metadata-store.js';
import * as requests from '../server/requests.js';
import { HiveRuntime } from '../server/runtime.js';
import { HiveError, ensureStoreWritable } from '../server/ops.js';
import { createWithTopic } from './helpers/destinations.mjs';

const create = createWithTopic((...a) => requests.createRequest(...a));
const hives = ['a', 'b', 'c'].map((k, i) => ({ cell: `cell_${k}`, queen: `${i + 1}${i + 1}${i + 1}${i + 1}${i + 1}${i + 1}${i + 1}${i + 1}-1111-4111-8111-111111111111` }));

function fixture(t, state = 'migration-required') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-store-requests-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const metadata = new MetadataStore({ file: path.join(dir, 'metadata.json') });
  metadata.mutate(d => { for (const h of hives) d.cells[h.cell] = { id: h.cell, taskId: `task_${h.cell}`, enabled: true, queenSessionId: h.queen, queenGeneration: 1 }; });
  const members = new Map(hives.map(h => [h.queen, { sessionId: h.queen, taskId: `task_${h.cell}` }]));
  const sent = [];
  const rt = { paths: { attachmentDir: dir, root: dir }, metadata, pendingParticipants: new Map(), changed() {}, log() {}, beads: { status: { state, since: 1000 } }, snapshots: { graph: { beads: {} }, current: { error: null } } };
  const host = { schema, stores: { hive: rt }, sessions: { get: id => members.get(id) }, tasks: { forSession: id => ({ taskId: members.get(id)?.taskId }) }, deliver: async (id, text) => { sent.push({ id, text }); return { mode: 'live' }; } };
  rt.host = host;
  return { rt, host, sent };
}

test('every hive shares one store: queens asking during an outage are told the human already has its notice', async t => {
  const f = fixture(t);
  const raised = [];
  for (const h of hives) raised.push(await create(f.rt, f.host, h.queen, { title: 'Upgrade the Beads store?', body: 'bd 1.4 needs a one-way upgrade.' }));
  for (const r of raised) {
    assert.equal(r.audience, 'human');
    assert.deepEqual(r.storeOutage, { state: 'migration-required', since: 1000 });
    assert.match(r.store_notice, /already has one board notice/);
    assert.match(r.store_notice, /hive_withdraw_request/);
  }
  await requests.withdrawRequest(f.rt, f.host, hives[0].queen, { request_id: raised[0].id });
  const ready = HiveRuntime.prototype.backendChanged;
  const rt = Object.assign(f.rt, { _backendReady: false });
  rt.beads.status = { state: 'ready', since: 2000 };
  ready.call(rt, rt.beads.status);
  await new Promise(r => setImmediate(r));
  const notices = f.sent.filter(s => /Beads store needed the human/.test(s.text));
  assert.deepEqual(notices.map(s => s.id).sort(), [hives[1].queen, hives[2].queen].sort());
  for (const n of notices) assert.match(n.text, /withdraw it with hive_withdraw_request/);
  await requests.notifyStoreReadyAll(f.rt, f.host);
  assert.equal(f.sent.filter(s => /Beads store needed the human/.test(s.text)).length, 2, 'each requester is told once');
  const later = await create(f.rt, f.host, hives[0].queen, { title: 'Merge PR #1?', body: 'Approved and green.' });
  assert.equal(later.storeOutage, undefined);
  assert.equal(later.store_notice, undefined);
});

test('unrelated requests still reach the human while the store needs them', async t => {
  const f = fixture(t, 'missing-binary');
  const r = await create(f.rt, f.host, hives[1].queen, { title: 'Merge PR #2?', body: 'Approved and green.' });
  assert.equal(r.state, 'open');
  assert.equal(r.audience, 'human');
  assert.ok(r.store_notice);
});

test('store-not-ready errors tell agents not to ask the human about the store', () => {
  const rt = { metadata: { error: null }, beads: { status: { state: 'migration-required', detail: 'needs upgrade' } } };
  assert.throws(() => ensureStoreWritable(rt), err => err instanceof HiveError && err.code === 'setup-required' && /already has one board notice/.test(err.message) && /do not ask them/.test(err.message));
});

test('a store that is only being checked or created does not claim a board notice', () => {
  for (const state of ['unknown', 'uninitialized', 'error']) {
    const rt = { metadata: { error: null }, beads: { status: { state, detail: '' } } };
    assert.throws(() => ensureStoreWritable(rt), err => err.code === 'setup-required' && !/board notice/.test(err.message), state);
  }
});

test('an archived requester is recorded as failed and is not retried', async t => {
  const f = fixture(t);
  const r = await create(f.rt, f.host, hives[0].queen, { title: 'Upgrade the Beads store?', body: 'bd 1.4 needs a one-way upgrade.' });
  f.host.sessions.get(hives[0].queen).archived = true;
  f.rt.beads.status = { state: 'ready', since: 2000 };
  await requests.notifyStoreReadyAll(f.rt, f.host);
  await requests.notifyStoreReadyAll(f.rt, f.host);
  assert.equal(f.rt.metadata.read().requests[r.id].storeReadyNotice.state, 'failed');
  assert.equal(f.sent.filter(s => /Beads store needed the human/.test(s.text)).length, 0);
});
