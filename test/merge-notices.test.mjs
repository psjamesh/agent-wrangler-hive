import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HiveRuntime } from '../server/runtime.js';
import { createPrLabelSweep } from '../server/pr-label-discovery.js';
import { createPrLabeler } from '../server/pr-labels.js';
import { createPrTracker } from '../server/pr-tracking.js';
import { deliverMergeNotices, queueMergeNotices } from '../server/merge-notices.js';
import { collectWatchdog, createWatchdog } from '../server/watchdog.js';

const SID = '22222222-2222-4222-8222-222222222222';
const PR = 'https://github.com/example/repo/pull/42';
const SHA = 'a'.repeat(40);
const INSTRUCTION = /finish|close|hive_finish_bead|hive_context|acknowledge|should|must/i;

function sweepFixture() {
  const doc = { cells: { cell: { id: 'cell', taskId: 'task', rootBeadId: 'hive-root', enabled: true } }, bindings: { cell: [{ active: true, sessionId: SID, beadId: 'hive-a' }] }, prLabels: {} };
  const runtime = { metadata: { read: () => doc, mutate: fn => fn(doc) }, pendingParticipants: new Map() };
  const f = { doc, runtime, time: 1000, links: [PR], state: 'OPEN', mergedAt: null, reads: 0 };
  f.host = { version: '1.70.0', sessions: { list: () => [{ sessionId: SID }] }, tasks: { forSession: () => ({ taskId: 'task' }) }, links: { get: () => f.links.map(url => ({ type: 'pr', url })) } };
  f.gh = async args => {
    if (args[0] === 'search') return '[]';
    if (args[1] === 'view' && args[4] === 'labels') return JSON.stringify({ labels: [{ name: 'hive' }] });
    if (args[1] === 'view') {
      f.reads++;
      assert.match(args[4], /mergeCommit,mergedAt$/);
      return JSON.stringify({ state: f.state, id: 'node:42', createdAt: '1970-01-01T00:00:00Z', ...(f.state === 'MERGED' ? { mergeCommit: { oid: SHA.toUpperCase() }, mergedAt: f.mergedAt } : { mergeCommit: null, mergedAt: null }) });
    }
    return '';
  };
  f.restart = () => {
    f.sweep = createPrLabelSweep({ runtime, host: f.host, now: () => f.time,
      labeler: createPrLabeler({ gh: f.gh, now: () => f.time }), tracker: createPrTracker({ gh: f.gh, now: () => f.time }) });
  };
  f.restart();
  f.notices = () => Object.values(doc.cells.cell.mergeNotices || {});
  return f;
}

test('an observed OPEN to MERGED transition queues one notice per associated cell with the merge sha', async () => {
  const f = sweepFixture();
  await f.sweep.run();
  assert.equal(f.doc.prLabels[PR].state, 'OPEN');
  assert.deepEqual(f.notices(), []);
  f.time = 60000;
  f.state = 'MERGED';
  f.mergedAt = new Date(30000).toISOString();
  await f.sweep.run();
  assert.equal(f.doc.prLabels[PR].mergeSha, SHA);
  assert.deepEqual(f.notices().map(n => [n.beadId, n.url, n.mergeSha, n.state]), [['hive-a', PR, SHA, 'pending']]);
  f.time = 120000;
  f.restart();
  await f.sweep.run();
  assert.equal(f.notices().length, 1, 'later polls and restarts do not queue again');
});

test('a PR first seen already merged, or merged before Hive started watching, queues nothing', async () => {
  const f = sweepFixture();
  f.state = 'MERGED';
  f.mergedAt = new Date(500).toISOString();
  await f.sweep.run();
  assert.equal(f.doc.prLabels[PR].state, 'MERGED');
  assert.deepEqual(f.notices(), []);

  const g = sweepFixture();
  g.doc.prLabels[PR] = { url: PR, source: 'session-link', sessionId: SID, cellIds: ['cell'], associations: [{ cellId: 'cell', beadId: 'hive-a', kind: 'binding' }], beadIds: ['hive-a'], status: 'labelled', state: 'OPEN', nodeId: 'node:42', stateCheckedAt: 0 };
  g.doc.mergeNoticesSince = 1000;
  g.state = 'MERGED';
  g.mergedAt = new Date(900).toISOString();
  await g.sweep.run();
  assert.equal(g.doc.prLabels[PR].state, 'MERGED');
  assert.deepEqual(g.notices(), [], 'a merge older than the upgrade watermark is not announced');
});

test('a known CLOSED PR that is reopened and merged between polls is announced', async () => {
  const f = sweepFixture();
  f.state = 'CLOSED';
  await f.sweep.run();
  assert.equal(f.doc.prLabels[PR].state, 'CLOSED');
  f.time = 60000;
  f.state = 'MERGED';
  f.mergedAt = new Date(30000).toISOString();
  f.host.links.get = () => [{ type: 'pr', url: PR, checkStatusFetchedAt: new Date(50000).toISOString() }];
  await f.sweep.run();
  assert.equal(f.doc.prLabels[PR].state, 'MERGED');
  assert.deepEqual(f.notices().map(n => n.state), ['pending']);
});

test('hive-root associations are not announced', () => {
  const doc = { mergeNoticesSince: 0, cells: { cell: { id: 'cell' } } };
  queueMergeNotices(doc, { url: PR, nodeId: 'n', state: 'MERGED', associations: [{ cellId: 'cell', beadId: 'root', kind: 'cell-root' }] }, { state: 'OPEN', nodeId: 'n' }, 1);
  assert.equal(doc.cells.cell.mergeNotices, undefined);
});

function runtimeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-merge-notice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rt = new HiveRuntime({ env: { AW_DATA_DIR: dir } });
  let now = 200000000;
  const sessions = { queen: { status: 'idle' }, worker: { status: 'working', lastActivity: now } };
  const sent = [];
  const f = { rt, sessions, sent, deliverResult: { mode: 'live' } };
  const host = { stores: { hive: rt }, sessions: { get: id => sessions[id] }, deliver: async (id, text) => { sent.push({ id, text }); return typeof f.deliverResult === 'function' ? f.deliverResult(id) : f.deliverResult; } };
  rt.metadata.lifetime.attach(rt, host);
  const beads = { root: { id: 'root', status: 'open', kind: 'goal' }, ws: { id: 'ws', parentId: 'root', status: 'open', kind: 'workstream' }, work: { id: 'work', parentId: 'ws', status: 'in_progress', title: 'Build the thing', ownerSessionId: 'worker', updatedAt: now } };
  rt.snapshots = { current: { loadedAt: now, error: null, graph: { beads, edges: [] } }, get graph() { return this.current.graph; } };
  rt.beads.status.state = 'ready';
  rt.beads.show = async id => {
    const bead = beads[id];
    return bead && { id, title: bead.title, status: bead.status, issue_type: 'task', assignee: bead.ownerSessionId ? `aw:${bead.ownerSessionId}` : null };
  };
  rt.metadata.mutate(d => { d.cells.cell = { id: 'cell', rootBeadId: 'root', enabled: true, queenSessionId: 'queen' }; });
  Object.assign(f, { dir, host, beads, now: () => now, advance: ms => { now += ms; } });
  f.merge = () => rt.metadata.mutate(d => {
    d.mergeNoticesSince = 0;
    queueMergeNotices(d, { url: PR, nodeId: 'n', state: 'MERGED', mergeSha: SHA, associations: [{ cellId: 'cell', beadId: 'work', kind: 'binding' }] }, { state: 'OPEN', nodeId: 'n' }, now);
  });
  f.notice = () => Object.values(rt.metadata.cell('cell').mergeNotices || {})[0];
  f.flags = () => collectWatchdog(rt, host, rt.metadata.cell('cell'), now).filter(x => x.kind === 'merge_notice_undelivered');
  f.deliver = () => deliverMergeNotices(rt, host, now, { timeoutMs: 1000 });
  return f;
}

test('the owner gets one neutral notice and the queen is not flagged', async t => {
  const f = runtimeFixture(t);
  f.merge();
  await f.deliver();
  assert.deepEqual(f.sent.map(s => s.id), ['worker']);
  assert.equal(f.sent[0].text, `[Hive] PR ${PR} linked to work (Build the thing) merged as ${SHA}.`);
  assert.doesNotMatch(f.sent[0].text, INSTRUCTION);
  assert.equal(f.notice().state, 'delivered');
  await f.deliver();
  f.merge();
  await f.deliver();
  assert.equal(f.sent.length, 1, 'repeat passes and re-queues deliver once');
  assert.deepEqual(f.flags(), []);
  f.advance(7 * 86400000);
  assert.deepEqual(f.flags(), [], 'an open cell alone is never flagged');
  assert.equal(f.rt.beads.status.state, 'ready');
});

test('a cell without an owner sends the notice to the queen', async t => {
  const f = runtimeFixture(t);
  f.beads.work.ownerSessionId = null;
  f.merge();
  await f.deliver();
  assert.deepEqual(f.sent.map(s => s.id), ['queen']);
  assert.match(f.sent[0].text, /merged as a{40}\. The cell has no owner session\.$/);
  assert.doesNotMatch(f.sent[0].text, INSTRUCTION);
  assert.deepEqual(f.flags(), []);
});

test('a disabled hive keeps its notices queued until it is enabled', async t => {
  const f = runtimeFixture(t);
  f.merge();
  f.rt.metadata.mutate(d => { d.cells.cell.enabled = false; });
  await f.deliver();
  assert.deepEqual(f.sent, []);
  assert.equal(f.notice().state, 'pending');
  f.rt.metadata.mutate(d => { d.cells.cell.enabled = true; });
  await f.deliver();
  assert.deepEqual(f.sent.map(s => s.id), ['worker']);
});

test('a closed cell gets no notice and no flag', async t => {
  const f = runtimeFixture(t);
  f.beads.work.status = 'closed';
  f.merge();
  await f.deliver();
  assert.deepEqual(f.sent, []);
  assert.equal(f.notice().state, 'skipped');
  assert.deepEqual(f.flags(), []);
});

test('a failed delivery flags the queen once through the watchdog and is not resent', async t => {
  const f = runtimeFixture(t);
  f.deliverResult = id => id === 'worker' ? { mode: 'error', error: 'mailbox refused' } : { mode: 'live' };
  f.merge();
  const watchdog = createWatchdog({ runtime: f.rt, host: f.host, now: f.now });
  await watchdog.run();
  assert.equal(f.notice().state, 'failed');
  const toQueen = f.sent.filter(s => s.id === 'queen');
  assert.equal(f.sent.filter(s => s.id === 'worker').length, 1);
  assert.equal(toQueen.length, 1);
  assert.match(toQueen[0].text, /merge_notice_undelivered/);
  assert.match(toQueen[0].text, /mailbox refused/);
  f.advance(60000);
  await watchdog.run();
  await createWatchdog({ runtime: f.rt, host: f.host, now: f.now }).run();
  assert.equal(f.sent.length, 2, 'neither the notice nor the flag repeats');
  assert.equal(f.flags().length, 1, 'the flag stays visible until the cell closes');
  f.beads.work.status = 'closed';
  assert.deepEqual(f.flags(), []);
});

test('a failed queen digest is not retried on later passes or restarts', async t => {
  const f = runtimeFixture(t);
  f.deliverResult = { mode: 'error', error: 'refused' };
  f.merge();
  const watchdog = createWatchdog({ runtime: f.rt, host: f.host, now: f.now });
  await watchdog.run();
  for (let i = 0; i < 3; i++) { f.advance(60000); await watchdog.run(); }
  await createWatchdog({ runtime: f.rt, host: f.host, now: f.now }).run();
  assert.equal(f.sent.filter(s => s.id === 'queen').length, 1);
  assert.equal(f.flags().length, 1);
});

test('undelivered notices beyond the digest limit stay in attention', async t => {
  const f = runtimeFixture(t);
  f.deliverResult = id => id === 'worker' ? { mode: 'error', error: 'refused' } : { mode: 'live' };
  const urls = Array.from({ length: 11 }, (_, i) => `https://github.com/example/repo/pull/${100 + i}`);
  f.rt.metadata.mutate(d => {
    d.mergeNoticesSince = 0;
    for (const url of urls) queueMergeNotices(d, { url, nodeId: url, state: 'MERGED', mergeSha: SHA, associations: [{ cellId: 'cell', beadId: 'work', kind: 'binding' }] }, { state: 'OPEN', nodeId: url }, f.now());
  });
  await createWatchdog({ runtime: f.rt, host: f.host, now: f.now }).run();
  assert.equal(f.sent.filter(s => s.id === 'queen').length, 1);
  assert.deepEqual(f.flags().map(x => x.pr_url).sort(), [...urls].sort());
  assert.equal(Object.values(f.rt.metadata.cell('cell').watchdogFlags).filter(x => x.kind === 'merge_notice_undelivered').length, 11);
});

for (const [label, change] of [['archived', s => { s.worker.archived = true; }], ['exited', s => { s.worker.status = 'exited'; }], ['gone', s => { delete s.worker; }]]) {
  test(`an ${label} owner is not sent the notice and the queen is flagged`, async t => {
    const f = runtimeFixture(t);
    change(f.sessions);
    f.merge();
    await f.deliver();
    assert.deepEqual(f.sent, []);
    assert.equal(f.notice().state, 'undeliverable');
    const [flag] = f.flags();
    assert.equal(flag?.bead_id, 'work');
    assert.equal(flag.pr_url, PR);
    assert.match(flag.reason, /owner worker/);
    f.beads.work.status = 'closed';
    assert.deepEqual(f.flags(), [], 'closing the cell clears the flag');
  });
}

test('a queued notice survives a restart; one interrupted mid-send is never resent', async t => {
  const f = runtimeFixture(t);
  f.merge();
  const reloaded = new HiveRuntime({ env: { AW_DATA_DIR: f.dir } });
  assert.equal(Object.values(reloaded.metadata.read().cells.cell.mergeNotices)[0].state, 'pending');
  assert.equal(reloaded.metadata.read().mergeNoticesSince, 0);
  f.rt.metadata.mutate(d => { Object.values(d.cells.cell.mergeNotices)[0].state = 'sending'; });
  await f.deliver();
  assert.deepEqual(f.sent, []);
  assert.equal(f.notice().state, 'uncertain');
  assert.equal(f.flags().length, 1);
});

test('on a host with info mail the merge notice is info mail and wakes nobody', async t => {
  const f = runtimeFixture(t);
  const mailed = [];
  f.host.version = '2.9.0';
  f.host.mail = { send: (to, text, opts) => { mailed.push({ to, text, opts }); return { id: 'x' }; } };
  f.merge();
  await f.deliver();
  assert.deepEqual(f.sent, []);
  assert.deepEqual(mailed.map(m => [m.to, m.opts]), [['worker', { type: 'info' }]]);
  assert.equal(f.notice().state, 'delivered');
});
