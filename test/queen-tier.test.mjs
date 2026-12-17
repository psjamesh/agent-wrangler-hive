import test from 'node:test';
import assert from 'node:assert/strict';
import { launchQueen } from '../server/sessions.js';
import { configHandlers } from '../server/handlers.js';
import { queenTierAgents as catalog } from './helpers/agents.mjs';
import { QUEEN_TIERS, queenTierLaunch, withQueenTier } from '../public/queen-tier.js';

function fixture(agents = { list: async () => catalog() }) {
  let doc = { cells: { cell: { id: 'cell', taskId: 'task', enabled: true, queenGeneration: 0, queens: [] } }, launches: {}, bindings: {} };
  const rt = { pendingParticipants: new Map(), metadata: { read: () => doc, cell: (id) => doc.cells[id], mutate(fn) { const d = structuredClone(doc); fn(d); doc = d; } }, changed() {}, log() {}, boardProjection: () => ({}) };
  const spawned = [];
  const host = { stores: { hive: rt }, tasks: { get: (id) => ({ name: id }) }, sessions: { get: () => null, list: () => [], spawn: async (opts) => { spawned.push(opts); return { sessionId: `s${spawned.length}` }; } } };
  if (agents) host.agents = agents;
  return { rt, host, spawned, last: () => spawned.at(-1) };
}

const launch = (f, args) => launchQueen(f.rt, f.host, { cellId: 'cell', ...args });

test('the tier table names the strong model and effort for Claude and Codex only', () => {
  assert.deepEqual(Object.keys(QUEEN_TIERS).sort(), ['claude', 'codex']);
  assert.equal(QUEEN_TIERS.claude.model, 'claude-opus-5-5');
  assert.equal(QUEEN_TIERS.codex.model, 'gpt-6.1-sol');
  assert.deepEqual(queenTierLaunch(catalog(), 'claude'), { model: 'opus', effort: 'high' });
  assert.deepEqual(queenTierLaunch(catalog(), 'codex'), { model: 'gpt-6.1-sol', effort: 'high' });
  assert.equal(queenTierLaunch(catalog(), 'gemini'), null);
});

test('the tier uses only models the host offers', () => {
  const noOpus = catalog().map((a) => a.id === 'claude' ? { ...a, models: a.models.filter((m) => m.value !== 'opus') } : a);
  assert.equal(queenTierLaunch(noOpus, 'claude'), null);
  assert.deepEqual(withQueenTier(noOpus, 'claude', {}), { model: '', effort: '' });
  const noHigh = catalog().map((a) => a.id === 'claude' ? { ...a, models: [{ value: 'opus', resolved: 'claude-opus-5-5', efforts: ['medium'] }] } : a);
  assert.deepEqual(queenTierLaunch(noHigh, 'claude'), { model: 'opus', effort: '' });
});

test('a queen launched with no model or effort gets the Claude tier', async () => {
  const f = fixture();
  await launch(f, {});
  assert.equal(f.last().agent, 'claude');
  assert.equal(f.last().model, 'opus');
  assert.equal(f.last().effort, 'high');
});

test('a Codex queen with no model gets the Codex tier', async () => {
  const f = fixture();
  await launch(f, { agent: 'codex', model: '', effort: '' });
  assert.equal(f.last().agent, 'codex');
  assert.equal(f.last().model, 'gpt-6.1-sol');
  assert.equal(f.last().effort, 'high');
});

test('an explicit weaker model launches as chosen, with its effort left alone', async () => {
  const f = fixture();
  await launch(f, { agent: 'claude', model: 'sonnet' });
  assert.equal(f.last().model, 'sonnet');
  assert.equal('effort' in f.last(), false);
  await launch(f, { agent: 'claude', model: 'haiku', effort: 'medium' });
  assert.equal(f.last().model, 'haiku');
  assert.equal(f.last().effort, 'medium');
});

test('an explicit effort on the tier model is kept', async () => {
  const f = fixture();
  await launch(f, { agent: 'claude', effort: 'xhigh' });
  assert.equal(f.last().model, 'opus');
  assert.equal(f.last().effort, 'xhigh');
  await launch(f, { agent: 'claude', model: 'opus' });
  assert.equal(f.last().effort, 'high');
});

test('an agent without a tier launches unchanged', async () => {
  const f = fixture();
  await launch(f, { agent: 'gemini' });
  assert.equal(f.last().agent, 'gemini');
  assert.equal('model' in f.last(), false);
  assert.equal('effort' in f.last(), false);
});

for (const [name, agents] of [['missing', null], ['failing', { list: async () => { throw new Error('offline'); } }], ['invalid', { list: async () => 'nope' }]]) {
  test(`a ${name} agents catalog launches the queen unchanged`, async () => {
    const f = fixture(agents);
    await launch(f, {});
    assert.equal('model' in f.last(), false);
    assert.equal('effort' in f.last(), false);
    assert.equal('agent' in f.last(), false);
  });
}

test('the human launch handler applies the tier and keeps explicit choices', async () => {
  const f = fixture();
  const handle = async (msg) => { let out; await configHandlers.find((h) => h.type === 'hive-queen-launch').handler(msg, f.host, (r) => { out = r; }); return out; };
  assert.equal((await handle({ cellId: 'cell' })).ok, true);
  assert.deepEqual([f.last().model, f.last().effort], ['opus', 'high']);
  f.rt.metadata.mutate((d) => { for (const l of Object.values(d.launches)) l.state = 'launched'; });
  assert.equal((await handle({ cellId: 'cell', agent: 'claude', model: 'sonnet', effort: '' })).ok, true);
  assert.equal(f.last().model, 'sonnet');
  assert.equal('effort' in f.last(), false);
});
