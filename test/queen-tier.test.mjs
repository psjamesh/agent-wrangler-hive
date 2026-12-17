import test from 'node:test';
import assert from 'node:assert/strict';
import { launchQueen } from '../server/sessions.js';
import { configHandlers } from '../server/handlers.js';
import { queenTierAgents as catalog } from './helpers/agents.mjs';
import { QUEEN_TIERS, queenModelStatus, queenTierLaunch, withQueenTier } from '../public/queen-tier.js';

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

test('overlapping launches cannot both spawn while the catalog is read', async () => {
  const resolvers = [];
  const f = fixture({ list: () => new Promise((resolve) => resolvers.push(resolve)) });
  const first = launch(f, {});
  const second = launch(f, {}).then(() => 'launched', (err) => err.message);
  resolvers[0](catalog());
  await first;
  resolvers[1]?.(catalog());
  assert.match(await second, /already pending/);
  assert.equal(f.spawned.length, 1);
  assert.equal(f.last().model, 'opus');
});

test('a launch whose run ends during the catalog read is recorded as failed', async () => {
  let resolve;
  const f = fixture({ list: () => new Promise((r) => { resolve = r; }) });
  let current = true;
  f.rt.metadata.lifetime = { assertCurrent() { if (!current) throw new Error('Hive restarted'); }, isCurrent: () => current };
  const pending = launch(f, {});
  current = false;
  resolve(catalog());
  await assert.rejects(pending, /Hive restarted/);
  assert.equal(Object.values(f.rt.metadata.read().launches)[0].state, 'failed');
  assert.equal(f.spawned.length, 0);
});

test('stronger Codex families and dated Claude ids rank against the tier', () => {
  const agents = catalog().map((a) => a.id === 'codex' ? { ...a, models: [...a.models, { value: 'gpt-6.3-astra', resolved: 'gpt-6.3-astra' }] } : a);
  assert.equal(queenModelStatus({ agent: 'codex', currentModel: 'gpt-6.3-astra' }, agents).state, 'strong');
  assert.equal(queenModelStatus({ agent: 'codex', model: 'gpt-6.3-astra' }, agents).state, 'strong');
  assert.equal(queenModelStatus({ agent: 'codex', model: 'gpt-6-astra' }, agents).state, 'strong');
  assert.equal(queenModelStatus({ agent: 'codex', currentModel: 'gpt-6.2-sol' }, agents).state, 'strong');
  assert.equal(queenModelStatus({ agent: 'codex', currentModel: 'gpt-6.1-terra' }, agents).state, 'weak');
  assert.equal(queenModelStatus({ agent: 'codex', currentModel: 'gpt-6-luna' }, agents).state, 'weak');
  for (const model of ['claude-opus-5-5-20260101', 'claude-fable-5-2-20260101']) assert.equal(queenModelStatus({ agent: 'claude', currentModel: model }, agents).state, 'strong');
  assert.equal(queenModelStatus({ agent: 'claude', currentModel: 'claude-opus-4-20260101' }, agents).state, 'weak');
});

test('a model Hive cannot rank stays flagged and says so', () => {
  const status = queenModelStatus({ agent: 'codex', currentModel: 'gpt-reserve' }, catalog());
  assert.equal(status.state, 'unranked');
  assert.match(status.text, /on gpt-reserve, which Hive cannot rank against the strong tier\. Queens should be on a strong model: gpt-6\.1-sol at high effort\./);
  assert.equal(queenModelStatus({ agent: 'claude', model: 'opusplan' }, [{ id: 'claude', models: [{ value: 'opusplan', resolved: null }] }]).state, 'unranked');
});
