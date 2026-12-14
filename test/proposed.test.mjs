import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pickupFixture } from './helpers/pickup.mjs';
import { behave, hardenedAdapter } from './helpers/beads-fake.mjs';
import { fakeTimers } from './helpers/fake-timers.mjs';
import { createBeads, updateBead, claimBead, releaseBead, readyBeads, finishBead } from '../server/ops.js';
import { createWatchdog, collectWatchdog } from '../server/watchdog.js';
import { setPickup } from '../server/pickup.js';
import { spawnWorker } from '../server/workers.js';
import { normalizeIssue } from '../server/bead-model.js';
import { configHandlers } from '../server/handlers.js';
import { STATUS_LABEL, workCounts, countsSentence, childrenMap } from '../public/model.js';
import { primaryKind, markWords, legend } from '../public/cell-view.js';
import { primaryMark } from '../public/hex-grid.js';
import { proposedControl } from '../public/proposed.js';
import { installDom, walk } from './helpers/dom.mjs';

const DAY = 24 * 3600000;

async function fixture() {
  const f = pickupFixture();
  f.live.a.metadata.hive_pickup = { held: true };
  f.live.b.metadata.hive_pickup = { held: true };
  f.rt.watchdog = createWatchdog({ runtime: f.rt, host: f.host, now: f.now });
  return f;
}
const flags = f => collectWatchdog(f.rt, f.host, f.doc().cells.cell, f.now());

test('an open cell becomes proposed with no resume condition, stored as deferred with a marker', async () => {
  const f = await fixture();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed' });
  assert.equal(f.live.a.status, 'deferred');
  assert.match(f.live.a.metadata.hive_proposed.at, /^\d{4}-\d\d-\d\dT/);
  assert.equal(f.live.a.metadata.hive_proposed.by, 'aw:queen');
  await f.rt.snapshots.refresh();
  const bead = f.graph().beads.a;
  assert.equal(bead.status, 'proposed');
  assert.equal(bead.proposed.by, 'aw:queen');
  assert.equal(bead.pickup.held, true);
  assert.equal(bead.pickup.armed, false);
});

test('hive_create_beads creates proposed work held from pickup, and refuses proposed clusters and externals', async () => {
  const f = await fixture();
  const created = [];
  f.rt.beads.createMany = async ({ nodes }) => { created.push(...nodes); return { ids: Object.fromEntries(nodes.map(n => [n.key, `new-${n.key}`])) }; };
  await createBeads(f.rt, f.actor(), { beads: [{ ref: 'idea', title: 'Maybe one day', parent: 'ws', status: 'proposed', hold: false }] });
  assert.equal(created[0].status, 'deferred');
  assert.equal(created[0].proposed.by, 'aw:queen');
  assert.equal(created[0].pickup.held, true);
  await assert.rejects(createBeads(f.rt, f.actor(), { beads: [{ title: 'Folder', kind: 'workstream', status: 'proposed' }] }), /only work items can be proposed/);
  await assert.rejects(createBeads(f.rt, f.actor(), { beads: [{ title: 'Vendor', kind: 'external', parent: 'ws', status: 'proposed' }] }), /only work items can be proposed/);
});

test('promotion to open clears the marker and records who promoted it', async () => {
  const f = await fixture();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed' });
  await f.rt.snapshots.refresh();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'open' });
  assert.equal(f.live.a.status, 'open');
  assert.equal(f.live.a.metadata.hive_proposed, '');
  const evidence = f.live.a.metadata.hive_evidence.at(-1);
  assert.equal(evidence.label, 'Promoted from proposed to open');
  assert.equal(evidence.kind, 'status');
  assert.equal(evidence.by, 'aw:queen');
  assert.match(evidence.detail, /Proposed by aw:queen on \d{4}-\d\d-\d\d/);
  await f.rt.snapshots.refresh();
  assert.equal(f.graph().beads.a.status, 'open');
  assert.equal(f.graph().beads.a.proposed, null);
});

test('proposed cells are never ready, claimable, launched or marked ready', async () => {
  const f = await fixture();
  f.live.a.metadata.hive_pickup = {};
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed' });
  await f.rt.snapshots.refresh();
  assert.ok(!readyBeads(f.rt, f.actor(), {}).ready.some(b => b.bead_id === 'a'));
  await assert.rejects(claimBead(f.rt, f.actor(), { bead_id: 'a' }), /proposed.*Promote it first/);
  await assert.rejects(setPickup(f.rt, f.host, f.actor(), { bead_id: 'a', ready: true, profile: f.profile }), /proposed.*Promote it/);
  await assert.rejects(spawnWorker(f.rt, f.host, f.actor(), { bead_id: 'a', ...f.profile }), /proposed.*Promote it first/);
  assert.equal(f.spawned.length, 0);
  assert.equal(f.live.a.assignee, undefined);
});

test('setting proposed clears an armed readiness mark so promotion never launches a worker by itself', async () => {
  const f = await fixture();
  await setPickup(f.rt, f.host, f.actor(), { bead_id: 'a', ready: true, profile: f.profile });
  assert.equal(f.live.a.metadata.hive_pickup.armed, true);
  await f.rt.snapshots.refresh();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed' });
  assert.equal(f.live.a.metadata.hive_pickup.armed, false);
  assert.equal(f.live.a.metadata.hive_pickup.held, true);
});

test('claimed work, clusters and the goal cannot be proposed, and release cannot set proposed', async () => {
  const f = await fixture();
  f.live.a.assignee = 'aw:queen'; f.live.a.status = 'in_progress';
  await f.rt.snapshots.refresh();
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed' }), /Release the claim/);
  await assert.rejects(releaseBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed' }), /cannot be released as proposed/);
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'ws', status: 'proposed' }), /only work items can be proposed/);
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'root', status: 'proposed' }), /goal cannot be proposed/);
});

test('a proposed cell cannot become a cluster or take a resume condition, and deferring it needs one', async () => {
  const f = await fixture();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed' });
  await f.rt.snapshots.refresh();
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', kind: 'workstream' }), /only work items can be proposed/);
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', resume_review_at: '2099-01-01' }), /only applies to a deferred cell/);
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'deferred' }), /structured/);
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'deferred', resume_review_at: '2099-01-01' });
  assert.equal(f.live.a.status, 'deferred');
  assert.equal(f.live.a.metadata.hive_proposed, '');
  assert.equal(f.live.a.metadata.hive_evidence.at(-1).label, 'Promoted from proposed to deferred');
  await f.rt.snapshots.refresh();
  assert.equal(f.graph().beads.a.status, 'deferred');
});

test('moving deferred work to proposed drops its resume condition', async () => {
  const f = await fixture();
  f.live.a.status = 'deferred'; f.live.a.metadata.hive_resume = { reviewAt: '2099-01-01T00:00:00.000Z' };
  await f.rt.snapshots.refresh();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed' });
  assert.equal(f.live.a.metadata.hive_resume, '');
  await f.rt.snapshots.refresh();
  assert.equal(f.graph().beads.a.status, 'proposed');
  assert.equal(f.graph().beads.a.resume, null);
});

test('the watchdog raises no wait, deferral or idle flags for an old proposed cell', async () => {
  const f = await fixture();
  f.live.a.dependencies.push({ issue_id: 'a', depends_on_id: 'b', type: 'blocks' });
  f.live.a.status = 'deferred';
  f.live.a.metadata.hive_proposed = { at: '2026-01-01T00:00:00.000Z', by: 'aw:queen' };
  f.live.a.metadata.hive_waiting_for = 'Waiting for the human to decide';
  f.live.a.metadata.hive_pickup = {};
  f.live.a.updated_at = new Date(f.now() - 60 * DAY).toISOString();
  f.live.b.status = 'deferred';
  f.live.b.metadata.hive_waiting_for = 'Waiting for the human to decide';
  f.live.b.updated_at = new Date(f.now() - 60 * DAY).toISOString();
  await f.rt.snapshots.refresh();
  await f.rt.watchdog.run();
  const kinds = id => flags(f).filter(x => x.bead_id === id).map(x => x.kind);
  assert.deepEqual(kinds('a'), []);
  assert.ok(kinds('b').includes('deferred_due') || kinds('b').includes('unstructured_wait'), 'an ordinary deferred cell is still flagged');
});

test('a proposed cell stays proposed when its last prerequisite closes', async () => {
  const f = await fixture();
  f.live.a.dependencies.push({ issue_id: 'a', depends_on_id: 'b', type: 'blocks' });
  await f.rt.snapshots.refresh();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed' });
  f.live.b.status = 'closed';
  await f.rt.snapshots.refresh();
  await f.rt.watchdog.run();
  await f.rt.snapshots.refresh();
  assert.equal(f.live.a.status, 'deferred');
  assert.equal(f.graph().beads.a.status, 'proposed');
  assert.equal(f.delivered.length, 0);
});

test('existing cells are unaffected: deferred without a marker stays deferred and a stale marker never hides open work', () => {
  const raw = (status, metadata = {}) => ({ id: 'x-1', title: 'X', status, metadata });
  assert.equal(normalizeIssue(raw('deferred')).status, 'deferred');
  assert.equal(normalizeIssue(raw('deferred', { hive_proposed: '' })).status, 'deferred');
  assert.equal(normalizeIssue(raw('open', { hive_proposed: { at: '2026-01-01T00:00:00.000Z' } })).status, 'open');
  assert.equal(normalizeIssue(raw('in_progress', { hive_proposed: JSON.stringify({ at: '2026-01-01T00:00:00.000Z' }) })).status, 'in_progress');
  const proposed = normalizeIssue(raw('deferred', { hive_proposed: JSON.stringify({ at: '2026-01-01T00:00:00.000Z', by: 'aw:human' }) }));
  assert.equal(proposed.status, 'proposed');
  assert.deepEqual(proposed.proposed, { at: '2026-01-01T00:00:00.000Z', by: 'aw:human' });
  assert.deepEqual(proposed.nativeMetadataKeys, []);
});

test('the adapter stores proposed as deferred, including in guards', async (t) => {
  const f = await hardenedAdapter(t, { clock: fakeTimers(), script: () => behave.ok('{}') });
  await f.adapter.update('hive-1', { status: 'proposed', proposed: { at: '2026-01-01T00:00:00.000Z', by: 'aw:human' } }, 'aw:human');
  const args = f.spawned.at(-1).args;
  assert.deepEqual(args.slice(args.indexOf('--status'), args.indexOf('--status') + 2), ['--status', 'deferred']);
  assert.ok(args.includes('hive_proposed={"at":"2026-01-01T00:00:00.000Z","by":"aw:human"}'));
  await f.adapter.update('hive-1', { title: 'Renamed' }, 'aw:human', () => ({ assignee: '', status: 'proposed' }));
  const guarded = f.spawned.at(-1).args;
  assert.equal(guarded[guarded.indexOf('--if-status') + 1], 'deferred');
});

test('the adapter writes created proposed work as deferred with its marker', async (t) => {
  let plan;
  const f = await hardenedAdapter(t, { clock: fakeTimers(), script: (args) => {
    if (args[0] === 'create') plan = JSON.parse(fs.readFileSync(args[args.indexOf('--graph') + 1], 'utf8'));
    return behave.ok(args[0] === 'create' ? '{"ids":{"idea":"hive-9"}}' : '');
  } });
  await f.adapter.createMany({ nodes: [{ key: 'idea', title: 'Idea', status: 'proposed', proposed: { at: '2026-01-01T00:00:00.000Z', by: 'aw:queen' } }] }, 'aw:queen', 'op_x');
  assert.equal(plan.nodes[0].status, 'deferred');
  assert.equal(plan.nodes[0].metadata.hive_proposed, '{"at":"2026-01-01T00:00:00.000Z","by":"aw:queen"}');
});

test('the human handler marks a cell proposed and promotes it', async () => {
  const f = await fixture();
  const handler = configHandlers.find(x => x.type === 'hive-bead-proposed');
  const send = msg => new Promise(resolve => handler.handler(msg, f.host, resolve));
  let reply = await send({ cellId: 'cell', beadId: 'a', proposed: true, expectedUpdatedAt: f.live.a.updated_at });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(f.live.a.metadata.hive_proposed.by, 'aw:human');
  assert.equal(f.graph().beads.a.status, 'proposed');
  reply = await send({ cellId: 'cell', beadId: 'a', proposed: false, expectedUpdatedAt: 'stale' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /changed since/);
  reply = await send({ cellId: 'cell', beadId: 'a', proposed: false, expectedUpdatedAt: f.live.a.updated_at });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(f.live.a.status, 'open');
  assert.equal(f.live.a.metadata.hive_evidence.at(-1).by, 'aw:human');
  reply = await send({ cellId: 'cell', beadId: 'a', proposed: 'yes' });
  assert.equal(reply.ok, false);
});

test('the map shows proposed distinctly from deferred, with words, a legend entry and its own count', (t) => {
  installDom(t);
  const bead = { id: 'h-1', status: 'proposed', kind: 'work' };
  assert.equal(primaryKind(bead, [], []), 'proposed');
  assert.equal(primaryKind(bead, ['h-2'], []), 'proposed');
  assert.equal(primaryKind({ ...bead, status: 'deferred' }, [], []), 'deferred');
  assert.match(markWords('proposed', bead), /^Proposed: .*never picked up/);
  assert.equal(STATUS_LABEL.proposed, 'Proposed');
  const shape = kind => walk(primaryMark(kind, kind)).map(e => e.getAttribute('d')).filter(Boolean).join(' ');
  const mark = primaryMark('proposed', 'Proposed');
  assert.equal(walk(mark).find(e => e.tagName === 'text')?.textContent, 'idea');
  assert.ok(walk(mark).some(e => e.tagName === 'rect'));
  assert.equal(shape('proposed'), '');
  assert.ok(shape('deferred'));
  const key = legend();
  assert.match(key.textContent, /proposed: idea, not planned or picked up/);
  const hive = { beads: { r: { id: 'r', status: 'open' }, p: { id: 'p', parentId: 'r', status: 'proposed', kind: 'work' }, o: { id: 'o', parentId: 'r', status: 'open', kind: 'work' } }, edges: [] };
  const counts = workCounts(hive, childrenMap(hive.beads), 'r');
  assert.equal(counts.proposed, 1);
  assert.equal(counts.open, 1);
  assert.match(countsSentence(counts), /1 open, 1 proposed/);
});

test('the details control proposes open work and promotes proposed work', (t) => {
  installDom(t);
  const forms = {};
  const sent = [];
  const ctx = { ui: { form: k => forms[k], patchForm: (k, v) => { forms[k] = { ...forms[k], ...v }; } }, send: (msg, { onReply }) => { sent.push(msg); onReply({ ok: true }); } };
  const cell = { id: 'cell', enabled: true, rootBeadId: 'root' };
  const open = proposedControl(ctx, cell, { id: 'a', kind: 'work', status: 'open', updatedAt: 'v1' });
  const button = walk(open).find(e => e.tagName === 'button');
  assert.equal(button.textContent, 'Mark as proposed');
  button.click();
  assert.deepEqual(sent[0], { type: 'hive-bead-proposed', cellId: 'cell', beadId: 'a', proposed: true, expectedUpdatedAt: 'v1' });
  const idea = proposedControl(ctx, cell, { id: 'b', kind: 'work', status: 'proposed', updatedAt: 'v2', proposed: { at: '2026-03-04T00:00:00.000Z' } });
  assert.match(idea.textContent, /Proposed on 2026-03-04: nobody plans to start it yet/);
  assert.equal(idea.getAttribute('aria-label'), 'Proposed idea');
  walk(idea).find(e => e.tagName === 'button').click();
  assert.equal(sent[1].proposed, false);
  assert.equal(proposedControl(ctx, cell, { id: 'c', kind: 'work', status: 'in_progress', ownerSessionId: 's' }), null);
  assert.equal(proposedControl(ctx, cell, { id: 'ws', kind: 'workstream', status: 'open' }), null);
  assert.equal(walk(proposedControl(ctx, { ...cell, enabled: false }, { id: 'b', kind: 'work', status: 'proposed' })).some(e => e.tagName === 'button'), false);
});

test('a proposed cell cannot become a cluster or external, even alongside a repeated proposed status', async () => {
  const f = await fixture();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed' });
  await f.rt.snapshots.refresh();
  for (const kind of ['workstream', 'external']) {
    await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed', kind }), /only work items can be proposed/);
  }
  assert.equal(f.live.a.metadata.hive_kind, 'work');
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'b', status: 'proposed', kind: 'workstream' }), /only work items can be proposed/);
});

test('a fresh export that shows the cell proposed refuses a kind change to a cluster', async () => {
  const f = await fixture();
  await f.rt.snapshots.refresh();
  const update = f.rt.beads.update;
  f.rt.beads.update = async (...args) => {
    f.live.a.status = 'deferred';
    f.live.a.metadata.hive_proposed = { at: '2026-01-01T00:00:00.000Z', by: 'aw:queen' };
    return update(...args);
  };
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', kind: 'external' }), /only work items can be proposed/);
});

test('a marker left by close and reopen is cleared by the next status write and never hides a real deferral', async () => {
  const f = await fixture();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed' });
  f.live.a.status = 'closed';
  f.live.a.status = 'open';
  assert.ok(f.live.a.metadata.hive_proposed.at, 'bd keeps metadata across close and reopen');
  await f.rt.snapshots.refresh();
  assert.equal(f.graph().beads.a.status, 'open');
  const out = await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'deferred', resume_review_at: '2026-01-02' });
  assert.ok(!out.updated.includes('proposed'));
  assert.equal(f.live.a.metadata.hive_proposed, '');
  await f.rt.snapshots.refresh();
  assert.equal(f.graph().beads.a.status, 'deferred');
  f.advance(Date.parse('2026-01-03T00:00:00Z') - f.now());
  assert.ok(flags(f).some(x => x.bead_id === 'a' && x.kind === 'deferred_due'));
});

test('finishing a proposed leaf clears its marker so a reopen is not proposed', async () => {
  const f = await fixture();
  await updateBead(f.rt, f.actor(), { bead_id: 'a', status: 'proposed' });
  await f.rt.snapshots.refresh();
  await finishBead(f.rt, f.actor(), { bead_id: 'a', outcome: 'dropped', summary: 'Not needed after all' });
  assert.equal(f.live.a.status, 'closed');
  assert.equal(f.live.a.metadata.hive_proposed, '');
  f.live.a.status = 'deferred';
  await f.rt.snapshots.refresh();
  assert.equal(f.graph().beads.a.status, 'deferred');
});

test('the adapter clears the marker on other status writes and fenced finishes', async (t) => {
  const marker = 'hive_proposed=';
  const f = await hardenedAdapter(t, { clock: fakeTimers(), script: (args) => behave.ok(args[0] === 'show' ? JSON.stringify([{ id: 'hive-1', status: args.includes('--readonly') ? 'in_progress' : 'deferred', assignee: '' }]) : '{}') });
  await f.adapter.update('hive-1', { status: 'deferred' }, 'aw:human');
  assert.ok(f.spawned.at(-1).args.includes(marker));
  await f.adapter.update('hive-1', { title: 'No status' }, 'aw:human');
  assert.ok(!f.spawned.at(-1).args.includes(marker));
  await f.adapter.finishFenced('hive-1', { summary: 'Dropped', outcome: 'dropped', reason: 'dropped: no' }, 'aw:human', () => {});
  assert.ok(f.spawned.at(-1).args.includes(marker));
});

test('the adapter clears the marker when a managed release restores deferred', async (t) => {
  const live = { id: 'hive-1', status: 'in_progress', assignee: 'aw:s' };
  const f = await hardenedAdapter(t, { clock: fakeTimers(), script: (args) => {
    if (args[0] === 'unclaim') live.assignee = '';
    if (args[0] === 'update' && args.includes('--status')) live.status = args[args.indexOf('--status') + 1];
    return behave.ok(args.includes('show') ? JSON.stringify([live]) : '{}');
  } });
  await f.adapter.release('hive-1', 'aw:s', { holder: 'aw:s', priorStatus: 'in_progress', status: 'deferred' });
  const restore = f.spawned.find(s => s.args.includes('update') && s.args.includes('deferred'));
  assert.ok(restore.args.includes('hive_proposed='));
  assert.equal(live.status, 'deferred');
});
