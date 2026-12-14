import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import { execFile as nodeExecFile } from 'node:child_process';
import { createBeadsAdapter } from '../../server/beads.js';

const executable = process.env.HIVE_TEST_BD || '/opt/homebrew/bin/bd';
const missing = (() => { try { fs.accessSync(executable, fs.constants.X_OK); return false; } catch { return true; } })();
const test = (name, fn) => nodeTest(name, { skip: missing ? `Native adapter tests need an executable bd at ${executable}. Set HIVE_TEST_BD.` : false }, fn);
const who = 'aw:00000000-0000-4000-8000-000000000001';
const other = 'aw:00000000-0000-4000-8000-000000000002';

async function store(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-adapter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const execFile = (exe, args, options, callback) => nodeExecFile(exe, args, { ...options, env: { ...options.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) } }, callback);
  const beads = createBeadsAdapter({ execFile, configuredPath: () => executable, workspaceDir: path.join(dir, 'workspace'), homeDir: path.join(dir, 'home'), scratchDir: path.join(dir, 'scratch') });
  const { state } = await beads.initialize();
  assert.equal(state.state, 'ready', state.detail);
  const { ids } = await beads.createMany({
    nodes: [
      { key: 'ws', title: 'Cluster', kind: 'workstream', issueType: 'epic' },
      { key: 'a', title: 'First', parentKey: 'ws', goal: 'Goal', acceptance: 'Done', summary: 'Initial summary', nextAction: 'Start' },
      { key: 'b', title: 'Second', parentKey: 'ws' },
    ],
    edges: [{ fromKey: 'b', toKey: 'a', type: 'blocks' }],
  }, who, 'op_native');
  const bead = async (id) => (await beads.loadSnapshot({ all: true })).beads[id];
  return { beads, ids, bead };
}

test('the probe reports a ready store with the bd version', async (t) => {
  const { beads } = await store(t);
  assert.equal(beads.status.state, 'ready');
  assert.match(beads.status.version, /^\d+\.\d+\.\d+$/);
});

test('creation keeps goal, acceptance, summary, metadata, parent and links', async (t) => {
  const { ids, bead, beads } = await store(t);
  const a = await bead(ids.a);
  assert.equal(a.goal, 'Goal');
  assert.equal(a.acceptance, 'Done');
  assert.equal(a.summary, 'Initial summary');
  assert.equal(a.nextAction, 'Start');
  assert.equal(a.parentId, ids.ws);
  const graph = await beads.loadSnapshot();
  assert.ok(graph.edges.some((e) => e.dependent === ids.b && e.prerequisite === ids.a && e.blocking));
});

test('a summary over an existing summary is replaced', async (t) => {
  const { ids, bead, beads } = await store(t);
  await beads.update(ids.a, { summary: 'Replaced summary' }, who);
  assert.equal((await bead(ids.a)).summary, 'Replaced summary');
  await beads.update(ids.a, { summary: 'Replaced summary', title: 'Same summary again' }, who);
  assert.equal((await bead(ids.a)).summary, 'Replaced summary');
});

test('an empty summary clears it', async (t) => {
  const { ids, bead, beads } = await store(t);
  await beads.update(ids.a, { summary: '' }, who);
  assert.equal((await bead(ids.a)).summary, '');
  await beads.update(ids.a, { summary: '' }, who);
  assert.equal((await bead(ids.a)).summary, '');
  await beads.update(ids.a, { summary: 'Set again' }, who);
  assert.equal((await bead(ids.a)).summary, 'Set again');
});

test('goal, acceptance and metadata update and clear', async (t) => {
  const { ids, bead, beads } = await store(t);
  await beads.update(ids.a, { goal: 'New goal', acceptance: '', nextAction: 'Next', waitingFor: 'Review' }, who);
  const a = await bead(ids.a);
  assert.equal(a.goal, 'New goal');
  assert.equal(a.acceptance, '');
  assert.equal(a.nextAction, 'Next');
  assert.equal(a.waitingFor, 'Review');
});

test('a summary change on a claimed item keeps its holder and status', async (t) => {
  const { ids, bead, beads } = await store(t);
  await beads.claim(ids.a, who);
  await beads.update(ids.a, { summary: 'Claimed summary' }, who);
  const a = await bead(ids.a);
  assert.equal(a.summary, 'Claimed summary');
  assert.equal(a.assignee, who);
  assert.equal(a.status, 'in_progress');
});

test('a guarded summary change is refused when another session holds the item', async (t) => {
  const { ids, bead, beads } = await store(t);
  await beads.claim(ids.a, other);
  await assert.rejects(() => beads.update(ids.a, { summary: 'Not mine' }, who, () => ({ assignee: who, status: 'in_progress' })));
  const a = await bead(ids.a);
  assert.equal(a.summary, 'Initial summary');
  assert.equal(a.assignee, other);
});

test('a proposed item is stored as deferred with a marker, refuses claims and promotes back to open', async (t) => {
  const { ids, bead, beads } = await store(t);
  const mark = { at: '2026-01-01T00:00:00.000Z', by: who };
  const { ids: created } = await beads.createMany({ nodes: [{ key: 'idea', title: 'Idea', parentId: ids.ws, status: 'proposed', proposed: mark }] }, who, 'op_proposed');
  assert.equal((await bead(created.idea)).status, 'proposed');
  assert.equal((await beads.show(created.idea)).status, 'deferred');
  await assert.rejects(() => beads.claim(created.idea, who), /proposed/);
  await beads.update(ids.a, { status: 'proposed', proposed: mark }, who, () => ({ assignee: '', status: 'open' }));
  let a = await bead(ids.a);
  assert.equal(a.status, 'proposed');
  assert.deepEqual(a.proposed, mark);
  await beads.update(ids.a, { status: 'open', proposed: '' }, who, () => ({ assignee: '', status: 'proposed' }));
  a = await bead(ids.a);
  assert.equal(a.status, 'open');
  assert.equal(a.proposed, null);
  await beads.update(ids.a, { status: 'deferred' }, who);
  assert.equal((await bead(ids.a)).status, 'deferred');
});

test('links are added and removed singly and in batches', async (t) => {
  const { ids, beads } = await store(t);
  await beads.link({ dependent: ids.a, prerequisite: ids.b, type: 'related' }, who);
  let graph = await beads.loadSnapshot();
  assert.ok(graph.edges.some((e) => e.dependent === ids.a && e.prerequisite === ids.b && e.type === 'related'));
  await beads.linkMany([{ dependent: ids.a, prerequisite: ids.b, remove: true }, { dependent: ids.b, prerequisite: ids.a, remove: true }], who, 'op_links');
  graph = await beads.loadSnapshot();
  assert.equal(graph.edges.filter((e) => [ids.a, ids.b].includes(e.dependent)).length, 0);
});

test('claim, release, close and reopen round-trip', async (t) => {
  const { ids, bead, beads } = await store(t);
  await beads.claim(ids.a, who);
  assert.equal((await bead(ids.a)).assignee, who);
  await beads.release(ids.a, who);
  assert.ok(!(await bead(ids.a)).assignee);
  await beads.close(ids.a, 'Delivered', who);
  assert.equal((await bead(ids.a)).status, 'closed');
  await beads.reopen([ids.a], 'Not finished', who);
  assert.equal((await bead(ids.a)).status, 'open');
});

test('deletion removes items', async (t) => {
  const { ids, beads } = await store(t);
  await beads.deleteMany([ids.b], who, () => {});
  const graph = await beads.loadSnapshot({ all: true });
  assert.equal(graph.beads[ids.b], undefined);
  assert.ok(graph.beads[ids.a]);
});

const olderExecutable = process.env.HIVE_TEST_BD_OLD;
nodeTest('a store made by an older bd opens, or upgrades on request and then opens', {
  skip: !olderExecutable || missing ? 'Set HIVE_TEST_BD_OLD to an older bd to test the upgrade path.' : false,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-upgrade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const execFile = (exe, args, options, callback) => nodeExecFile(exe, args, { ...options, env: { ...options.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) } }, callback);
  const paths = { workspaceDir: path.join(dir, 'workspace'), homeDir: path.join(dir, 'home'), scratchDir: path.join(dir, 'scratch') };
  const old = createBeadsAdapter({ execFile, configuredPath: () => olderExecutable, ...paths });
  assert.equal((await old.initialize()).state.state, 'ready');
  const { ids } = await old.createMany({ nodes: [{ key: 'a', title: 'Made by the older bd', summary: 'Old summary' }] }, who, 'op_old');
  const current = createBeadsAdapter({ execFile, configuredPath: () => executable, ...paths });
  const state = await current.probe();
  t.diagnostic(`bd ${state.version} on a store made by ${old.status.version}: ${state.state}`);
  assert.ok(['ready', 'migration-required'].includes(state.state), `${state.state}: ${state.detail}`);
  if (state.state === 'migration-required') {
    assert.match(state.migration.command, /migrate schema$/);
    const { backupDir, state: after } = await current.upgradeStore();
    assert.equal(after.state, 'ready', after.detail);
    assert.ok(fs.existsSync(path.join(backupDir, '.beads', 'metadata.json')));
    const restored = createBeadsAdapter({ execFile, configuredPath: () => olderExecutable, ...paths, workspaceDir: backupDir });
    assert.equal((await restored.probe()).state, 'ready', 'the backup still opens with the older bd');
    assert.notEqual((await old.probe()).state, 'ready', 'the older bd no longer opens the upgraded store');
  }
  assert.equal((await current.loadSnapshot()).beads[ids.a].summary, 'Old summary');
  await current.update(ids.a, { summary: 'New summary' }, who);
  assert.equal((await current.loadSnapshot()).beads[ids.a].summary, 'New summary');
});
