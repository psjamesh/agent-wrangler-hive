import test from 'node:test';
import assert from 'node:assert/strict';
import { launchQueen } from '../server/sessions.js';
import { configHandlers } from '../server/handlers.js';
import { queenAgents as catalog } from './helpers/agents.mjs';
import { DEFAULT_QUEEN_MODELS, modelMatches, queenDefault, queenModelList, queenRating, withQueenDefault } from '../public/queen-front.js';

function fixture({ list = async () => catalog(), setting } = {}) {
  let doc = { cells: { cell: { id: 'cell', taskId: 'task', enabled: true, queenGeneration: 0, queens: [] } }, launches: {}, bindings: {} };
  const rt = { pendingParticipants: new Map(), setting: (key) => (key === 'queenModels' ? setting : undefined), metadata: { read: () => doc, cell: (id) => doc.cells[id], mutate(fn) { const d = structuredClone(doc); fn(d); doc = d; } }, changed() {}, log() {}, boardProjection: () => ({}) };
  const spawned = [];
  const host = { stores: { hive: rt }, tasks: { get: (id) => ({ name: id }) }, sessions: { get: () => null, list: () => [], spawn: async (opts) => { spawned.push(opts); return { sessionId: `s${spawned.length}` }; } } };
  if (list) host.agents = { list };
  return { rt, host, spawned, last: () => spawned.at(-1) };
}

const launch = (f, args) => launchQueen(f.rt, f.host, { cellId: 'cell', ...args });

test('the approved list defaults to Opus and Sol, and parses commas and new lines', () => {
  assert.deepEqual(DEFAULT_QUEEN_MODELS, ['opus', 'sol']);
  for (const blank of [undefined, null, '', ' , \n', [], 42]) assert.deepEqual(queenModelList(blank), ['opus', 'sol']);
  assert.deepEqual(queenModelList('opus, sonnet\nsol, opus'), ['opus', 'sonnet', 'sol']);
  assert.deepEqual(queenModelList([' fable ', '', 'fable']), ['fable']);
});

test('entries match model families, so new versions match and lookalikes do not', () => {
  assert(modelMatches('claude-opus-5-5', ['opus']));
  assert(modelMatches('claude-opus-6-0-20270101', ['opus']));
  assert(modelMatches('Opus', ['opus']));
  assert(!modelMatches('opusplan', ['opus']));
  assert(modelMatches('gpt-6.1-sol', ['sol']));
  assert(modelMatches('gpt-7-sol', ['sol']));
  assert(!modelMatches('gpt-6-solar', ['sol']));
  assert(modelMatches('gpt-6.1-sol', ['gpt-6.1-sol']));
  assert(!modelMatches('gpt-6-sol', ['gpt-6.1-sol']));
  assert(!modelMatches('claude-sonnet-5-5', ['opus', 'sol']));
  assert(!modelMatches('', ['opus']));
  assert(!modelMatches('claude-opus-5-5', null));
});

test('the default is the first approved catalog model at medium effort', () => {
  assert.deepEqual(queenDefault(null, catalog(), 'claude'), { model: 'opus', effort: 'medium' });
  assert.deepEqual(queenDefault(null, catalog(), 'codex'), { model: 'gpt-6.1-sol', effort: 'medium' });
  assert.equal(queenDefault(null, catalog(), 'gemini'), null);
  assert.equal(queenDefault(null, null, 'claude'), null);
  assert.deepEqual(queenDefault('sonnet', catalog(), 'claude'), { model: 'sonnet', effort: 'medium' });
  const highOnly = catalog().map((a) => a.id === 'claude' ? { ...a, models: a.models.map((m) => m.value === 'opus' ? { ...m, efforts: ['high', 'xhigh'] } : m) } : a);
  assert.deepEqual(queenDefault(null, highOnly, 'claude'), { model: 'opus', effort: 'high' });
  const noOpus = catalog().map((a) => a.id === 'claude' ? { ...a, models: a.models.filter((m) => m.value !== 'opus') } : a);
  assert.equal(queenDefault(null, noOpus, 'claude'), null);
});

test('withQueenDefault keeps a chosen model and fills effort only for the default model', () => {
  assert.deepEqual(withQueenDefault(null, catalog(), 'claude', {}), { model: 'opus', effort: 'medium' });
  assert.deepEqual(withQueenDefault(null, catalog(), 'claude', { model: 'sonnet' }), { model: 'sonnet', effort: '' });
  assert.deepEqual(withQueenDefault(null, catalog(), 'claude', { effort: 'high' }), { model: 'opus', effort: 'high' });
  assert.deepEqual(withQueenDefault(null, catalog(), 'gemini', {}), { model: '', effort: '' });
});

test('a queen launched with no model or effort gets the default', async () => {
  const f = fixture();
  await launch(f, {});
  assert.deepEqual([f.last().agent, f.last().model, f.last().effort], ['claude', 'opus', 'medium']);
});

test('a saved approved list changes the launch default', async () => {
  const f = fixture({ setting: 'sonnet, opus' });
  await launch(f, {});
  assert.deepEqual([f.last().model, f.last().effort], ['sonnet', 'medium']);
});

test('a Codex queen defaults to Sol', async () => {
  const f = fixture();
  await launch(f, { agent: 'codex' });
  assert.deepEqual([f.last().agent, f.last().model, f.last().effort], ['codex', 'gpt-6.1-sol', 'medium']);
});

test('an explicit model launches as chosen, with its effort left alone', async () => {
  const f = fixture();
  await launch(f, { agent: 'claude', model: 'sonnet' });
  assert.equal(f.last().model, 'sonnet');
  assert.equal('effort' in f.last(), false);
  f.rt.metadata.mutate((d) => { for (const l of Object.values(d.launches)) l.state = 'launched'; });
  await launch(f, { agent: 'claude', model: 'haiku', effort: 'medium' });
  assert.deepEqual([f.last().model, f.last().effort], ['haiku', 'medium']);
});

test('an agent with no approved model launches unchanged', async () => {
  const f = fixture();
  await launch(f, { agent: 'gemini' });
  assert.deepEqual([f.last().agent, 'model' in f.last(), 'effort' in f.last()], ['gemini', false, false]);
});

for (const [name, opts] of [
  ['missing catalog', { list: null }],
  ['failing catalog', { list: async () => { throw new Error('offline'); } }],
]) {
  test(`a ${name} launches the queen unchanged`, async () => {
    const f = fixture(opts);
    await launch(f, {});
    assert.equal('model' in f.last(), false);
    assert.equal('effort' in f.last(), false);
    assert.equal('agent' in f.last(), false);
  });
}

test('the human launch handler applies the default and keeps explicit choices', async () => {
  const f = fixture();
  const handle = async (msg) => { let out; await configHandlers.find((h) => h.type === 'hive-queen-launch').handler(msg, f.host, (r) => { out = r; }); return out; };
  assert.equal((await handle({ cellId: 'cell' })).ok, true);
  assert.deepEqual([f.last().model, f.last().effort], ['opus', 'medium']);
  f.rt.metadata.mutate((d) => { for (const l of Object.values(d.launches)) l.state = 'launched'; });
  assert.equal((await handle({ cellId: 'cell', agent: 'claude', model: 'sonnet', effort: '' })).ok, true);
  assert.equal(f.last().model, 'sonnet');
  assert.equal('effort' in f.last(), false);
});

test('overlapping launches cannot both spawn while the catalog is read', async () => {
  const resolvers = [];
  const f = fixture({ list: () => new Promise((resolve) => resolvers.push(() => resolve(catalog()))) });
  const first = launch(f, {});
  const second = launch(f, {}).then(() => 'launched', (err) => err.message);
  await new Promise((r) => setImmediate(r));
  resolvers[0]();
  await first;
  resolvers[1]?.();
  assert.match(await second, /already pending/);
  assert.equal(f.spawned.length, 1);
  assert.equal(f.last().model, 'opus');
});

test('a run that ends during the catalog read spawns nothing', async () => {
  let release;
  const f = fixture({ list: () => new Promise((resolve) => { release = () => resolve(catalog()); }) });
  let current = true;
  f.rt.metadata.lifetime = { assertCurrent() { if (!current) throw new Error('Hive restarted'); }, isCurrent: () => current };
  const pending = launch(f, {});
  await new Promise((r) => setImmediate(r));
  current = false;
  release();
  await assert.rejects(pending, /Hive restarted/);
  assert.equal(f.spawned.length, 0);
});

const rate = (session, list) => queenRating({ agent: 'claude', ...session }, catalog(), list);

test('an approved model at medium or high effort is recommended', () => {
  for (const session of [
    { model: 'opus', effort: 'medium' },
    { model: 'opus', effort: 'high' },
    { model: 'opus' },
    { currentModel: 'claude-opus-5-5', effort: 'medium' },
    { currentModel: 'claude-opus-6-0-20270101', effort: 'high' },
  ]) {
    const s = rate(session);
    assert.deepEqual([s.state, s.marker], ['recommended', 'recommended'], JSON.stringify(session));
    assert.match(s.text, /: recommended\.$/);
  }
  const sol = queenRating({ agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, catalog());
  assert.equal(sol.state, 'recommended');
  assert.equal(sol.text, 'This queen runs gpt-6.1-sol at high effort: recommended.');
});

test('Fable and Astra are premium, for exceptional work only', () => {
  for (const session of [{ model: 'fable', effort: 'high' }, { model: 'fable', effort: 'low' }, { currentModel: 'claude-fable-5-2' }]) {
    const s = rate(session);
    assert.deepEqual([s.state, s.marker], ['premium', 'premium']);
    assert.match(s.text, /a premium model for exceptional work only\. Queens should run an approved model \(opus, sol\) at medium or high effort\./);
  }
  assert.equal(queenRating({ agent: 'codex', currentModel: 'gpt-6.1-astra', effort: 'xhigh' }, catalog()).state, 'premium');
});

test('a premium model on the approved list at medium or high effort is recommended', () => {
  assert.equal(rate({ model: 'fable', effort: 'high' }, 'opus, fable').state, 'recommended');
});

test('a model not on the list is not recommended, with the reason', () => {
  const s = rate({ model: 'sonnet', effort: 'high' });
  assert.deepEqual([s.state, s.reason, s.marker], ['not-recommended', 'not-approved', 'not recommended']);
  assert.equal(s.text, 'This queen runs claude-sonnet-5-5 at high effort: not recommended, because claude-sonnet-5-5 is not on the approved queen models list. Queens should run an approved model (opus, sol) at medium or high effort.');
  assert.equal(rate({ model: 'opusplan', effort: 'high' }).reason, 'not-approved');
  assert.equal(queenRating({ agent: 'codex', model: 'gpt-6.1-terra', effort: 'medium' }, catalog()).reason, 'not-approved');
});

test('an approved model at low, xhigh or max effort is not recommended', () => {
  for (const effort of ['low', 'xhigh', 'max']) {
    const s = rate({ model: 'opus', effort });
    assert.deepEqual([s.state, s.reason], ['not-recommended', 'effort']);
    assert.match(s.text, new RegExp(`because it was launched at ${effort} effort\\.`));
  }
});

test('an approved model at an effort Hive cannot see is not recommended', () => {
  const s = queenRating({ agent: 'codex', model: 'gpt-6.1-sol' }, catalog());
  assert.deepEqual([s.state, s.reason], ['not-recommended', 'unknown-effort']);
  assert.match(s.text, /because Hive can't tell which effort it was launched at\./);
  assert.equal(rate({ currentModel: 'claude-opus-9-9' }).reason, 'unknown-effort');
});

test('the observed model overrides the launch model', () => {
  const s = rate({ model: 'opus', currentModel: 'claude-sonnet-5-5-20260101', effort: 'high' });
  assert.deepEqual([s.state, s.reason], ['not-recommended', 'not-approved']);
  assert.match(s.text, /runs claude-sonnet-5-5-20260101 at high effort/);
  const back = rate({ model: 'sonnet', currentModel: 'claude-opus-5-5-20260101', effort: 'medium' });
  assert.equal(back.state, 'recommended');
  assert.equal(rate({ model: 'opus', currentModel: '<synthetic>', effort: 'medium' }).state, 'recommended');
});

test('an unknown model is said plainly and is not recommended', () => {
  for (const session of [{ model: null }, { model: '' }, { model: 'default' }, { model: 'Default' }, { currentModel: '<synthetic>' }]) {
    const s = rate(session);
    assert.deepEqual([s.state, s.reason, s.marker], ['not-recommended', 'unknown-model', 'not recommended']);
    assert.match(s.text, /^This queen is not recommended, because Hive can't tell which model it is running\./);
  }
  assert.equal(queenRating(null, catalog()), null);
});

test('ratings work without a catalog', () => {
  assert.equal(queenRating({ agent: 'claude', model: 'opus', effort: 'medium' }, null).state, 'recommended');
  assert.equal(queenRating({ agent: 'claude', model: 'sonnet', effort: 'medium' }, null).reason, 'not-approved');
  assert.equal(queenRating({ agent: 'gemini', model: 'gemini-pro' }, catalog()).reason, 'not-approved');
});
