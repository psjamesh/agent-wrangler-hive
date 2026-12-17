import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { launchQueen } from '../server/sessions.js';
import { configHandlers } from '../server/handlers.js';
import { readQueenRatings, readAgentRatings } from '../server/queen-front.js';
import { queenAgents as catalog, queenFrontRows, fakeFront, queenRatingsFor } from './helpers/agents.mjs';
import { QUEEN_MIN_QUALITY, QUEEN_QUALITY_MARGIN, queenDefault, queenRating, withQueenDefault } from '../public/queen-front.js';

function fixture({ list = async () => catalog(), front = fakeFront() } = {}) {
  let doc = { cells: { cell: { id: 'cell', taskId: 'task', enabled: true, queenGeneration: 0, queens: [] } }, launches: {}, bindings: {} };
  const rt = { pendingParticipants: new Map(), metadata: { read: () => doc, cell: (id) => doc.cells[id], mutate(fn) { const d = structuredClone(doc); fn(d); doc = d; } }, changed() {}, log() {}, boardProjection: () => ({}) };
  const spawned = [];
  const host = { stores: { hive: rt }, tasks: { get: (id) => ({ name: id }) }, sessions: { get: () => null, list: () => [], spawn: async (opts) => { spawned.push(opts); return { sessionId: `s${spawned.length}` }; } } };
  if (list || front) host.agents = { ...(list ? { list } : {}), ...(front ? { front } : {}) };
  return { rt, host, spawned, last: () => spawned.at(-1) };
}

const launch = (f, args) => launchQueen(f.rt, f.host, { cellId: 'cell', ...args });
const ratings = queenRatingsFor();
const withAstra = queenRatingsFor([...queenFrontRows(), { agent: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh', quality: 70, usd: 3, minutes: 30 }]);

test('no model names are stored in the queen policy', () => {
  const source = fs.readFileSync(new URL('../public/queen-front.js', import.meta.url), 'utf8') + fs.readFileSync(new URL('../server/queen-front.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /opus|sonnet|haiku|fable|gpt-|sol\b|astra|luna/i);
  assert.equal(QUEEN_QUALITY_MARGIN, 25);
  assert.equal(QUEEN_MIN_QUALITY, 55);
});

test('the default is the cheapest offered setting that would not be flagged', () => {
  assert.deepEqual(queenDefault(ratings, catalog(), 'claude'), { model: 'opus', effort: 'medium', quality: 55 });
  assert.deepEqual(queenDefault(withAstra, catalog(), 'codex'), { model: 'gpt-6.1-sol', effort: 'xhigh', quality: 70 });
  assert.equal(queenDefault(ratings, catalog(), 'gemini'), null);
  assert.equal(queenDefault(null, catalog(), 'claude'), null);
});

test('Terra is never a default, and an agent whose best is under the floor gets none', () => {
  assert.equal(queenDefault(ratings, catalog(), 'codex'), null);
  assert.deepEqual(withQueenDefault(ratings, catalog(), 'codex', {}), { model: '', effort: '' });
});

test('a setting the catalog does not offer is skipped for the next cheapest', () => {
  const noMedium = catalog().map((a) => a.id === 'claude' ? { ...a, models: a.models.map((m) => m.value === 'opus' ? { ...m, efforts: ['high', 'xhigh'] } : m) } : a);
  assert.deepEqual(queenDefault(ratings, noMedium, 'claude'), { model: 'opus', effort: 'high', quality: 62 });
  const noOpus = catalog().map((a) => a.id === 'claude' ? { ...a, models: a.models.filter((m) => m.value !== 'opus') } : a);
  assert.deepEqual(queenDefault(ratings, noOpus, 'claude'), { model: 'fable', effort: 'high', quality: 75 });
  const nothing = catalog().map((a) => a.id === 'claude' ? { ...a, models: a.models.filter((m) => !['opus', 'fable'].includes(m.value)) } : a);
  assert.equal(queenDefault(ratings, nothing, 'claude'), null);
});

test('readQueenRatings reads one front per model, excludes Terra and keeps dominated settings', async () => {
  const calls = [];
  const out = await readQueenRatings({ agents: { front: fakeFront(queenFrontRows(), calls) } }, catalog());
  assert.equal(out.read, '2026-12-14');
  assert.deepEqual(out.agents.claude.map((r) => `${r.model}/${r.effort}`).sort(), ['fable/high', 'fable/xhigh', 'haiku/high', 'opus/high', 'opus/low', 'opus/medium', 'opus/xhigh', 'sonnet/high', 'sonnet/medium']);
  assert.deepEqual(out.agents.codex.map((r) => r.model), ['gpt-6-luna']);
  assert(calls.every((c) => c.agents.length === 1));
  assert.equal(calls.filter((c) => c.agents[0] === 'claude').length, 5);
  assert.equal(calls.filter((c) => c.agents[0] === 'codex').length, 2);
  assert(calls.filter((c) => c.agents[0] === 'claude').every((c) => c.excludeModels.length === 4));
});

test('readQueenRatings keeps one row per setting when the host repeats rows', async () => {
  const out = await readQueenRatings({ agents: { front: async () => ({ front: queenFrontRows() }) } }, catalog());
  assert.equal(out.agents.claude.length, 9);
});

test('readQueenRatings and readAgentRatings tolerate a missing or failing front', async () => {
  assert.equal(await readQueenRatings({ agents: {} }, catalog()), null);
  assert.deepEqual(await readQueenRatings({ agents: { front: async () => { throw new Error('offline'); } } }, catalog()), { read: null, agents: {} });
  assert.equal(await readAgentRatings({ agents: { front: async () => { throw new Error('offline'); } } }, catalog(), 'claude'), null);
  assert.equal(await readAgentRatings({ agents: { front: () => new Promise(() => {}) } }, catalog(), 'claude', { timeoutMs: 5 }), null);
  const calls = [];
  const out = await readAgentRatings({ agents: { front: fakeFront(queenFrontRows(), calls) } }, catalog(), 'codex');
  assert.deepEqual(calls, [{ agents: ['codex'], excludeModels: ['gpt-6.1-terra'] }]);
  assert.deepEqual(out.agents.codex.map((r) => r.model), ['gpt-6-luna']);
});

test('a queen launched with no model or effort gets the default setting', async () => {
  const f = fixture();
  await launch(f, {});
  assert.deepEqual([f.last().agent, f.last().model, f.last().effort], ['claude', 'opus', 'medium']);
});

test('an explicit weaker model launches as chosen, with its effort left alone', async () => {
  const f = fixture();
  await launch(f, { agent: 'claude', model: 'sonnet' });
  assert.equal(f.last().model, 'sonnet');
  assert.equal('effort' in f.last(), false);
  await launch(f, { agent: 'claude', model: 'haiku', effort: 'medium' });
  assert.deepEqual([f.last().model, f.last().effort], ['haiku', 'medium']);
});

test('an explicit effort on the default model is kept, and a missing one is filled', async () => {
  const f = fixture();
  await launch(f, { agent: 'claude', effort: 'xhigh' });
  assert.deepEqual([f.last().model, f.last().effort], ['opus', 'xhigh']);
  await launch(f, { agent: 'claude', model: 'opus' });
  assert.equal(f.last().effort, 'medium');
  await launch(f, { agent: 'claude', model: 'fable' });
  assert.equal('effort' in f.last(), false);
});

test('agents with no measured setting over the floor launch unchanged', async () => {
  const f = fixture();
  await launch(f, { agent: 'codex' });
  assert.deepEqual([f.last().agent, 'model' in f.last(), 'effort' in f.last()], ['codex', false, false]);
  await launch(f, { agent: 'gemini' });
  assert.deepEqual([f.last().agent, 'model' in f.last()], ['gemini', false]);
});

for (const [name, opts] of [
  ['missing catalog', { list: null }],
  ['failing catalog', { list: async () => { throw new Error('offline'); } }],
  ['missing front', { front: null }],
  ['failing front', { front: async () => { throw new Error('offline'); } }],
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

test('overlapping launches cannot both spawn while the front is read', async () => {
  const resolvers = [];
  const f = fixture({ front: (options) => new Promise((resolve) => resolvers.push(() => resolve(fakeFront()(options)))) });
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

test('a run that ends during the front read spawns nothing', async () => {
  let release;
  const f = fixture({ front: (options) => new Promise((resolve) => { release = () => resolve(fakeFront()(options)); }) });
  let current = true;
  f.rt.metadata.lifetime = { assertCurrent() { if (!current) throw new Error('Hive restarted'); }, isCurrent: () => current };
  const pending = launch(f, {});
  await new Promise((r) => setImmediate(r));
  current = false;
  release();
  await assert.rejects(pending, /Hive restarted/);
  assert.equal(f.spawned.length, 0);
});

const rate = (session, r = ratings) => queenRating({ agent: 'claude', ...session }, r, catalog());

test('a queen within the margin of the best is not flagged', () => {
  assert.equal(rate({ model: 'fable', effort: 'xhigh' }).state, 'strong');
  assert.equal(rate({ model: 'opus', effort: 'xhigh' }).state, 'strong');
  assert.equal(rate({ model: 'opus', effort: 'medium' }).state, 'strong');
  assert.equal(rate({ model: 'opus', effort: 'high' }).state, 'strong');
  assert.equal(rate({ currentModel: 'claude-fable-5-2', effort: 'high' }).state, 'strong');
});

test('a queen rated clearly below the best is flagged with its figures', () => {
  const sonnetHigh = rate({ model: 'sonnet', effort: 'high' });
  assert.deepEqual([sonnetHigh.state, sonnetHigh.quality, sonnetHigh.best, sonnetHigh.marker], ['weak', 42, 78, 'rated 42 vs 78']);
  assert.match(sonnetHigh.text, /runs sonnet at high effort, rated 42 against 78\. Queens should run on a strong setting: Claude's best measured is 78/);
  assert.equal(rate({ model: 'opus', effort: 'low' }).marker, 'rated 37 vs 78');
  const observed = rate({ model: 'opus', effort: 'high', currentModel: 'claude-sonnet-5-5' });
  assert.deepEqual([observed.state, observed.quality, observed.marker], ['weak', 42, 'rated 42 vs 78']);
});

test('the recorded effort falls back to the model\'s automatic effort', () => {
  assert.equal(rate({ model: 'sonnet' }).quality, 28);
  assert.equal(rate({ model: 'haiku', effort: 'high' }).quality, 24);
  assert.equal(rate({ model: 'opus' }).state, 'strong');
});

test('an unmeasured setting whose model is rated well below the best is flagged at most', () => {
  const s = rate({ model: 'sonnet', effort: 'max' });
  assert.deepEqual([s.state, s.quality, s.atMost, s.marker], ['weak', 42, true, 'rated at most 42 vs 78']);
});

test('a dated observed id rates as its catalog model and overrides the recorded launch', () => {
  for (const model of ['sonnet', 'opus', null]) {
    const s = rate({ model, currentModel: 'claude-sonnet-5-5-20260101', effort: 'high' });
    assert.deepEqual([s.state, s.quality, s.marker], ['weak', 42, 'rated 42 vs 78']);
    assert.match(s.text, /runs claude-sonnet-5-5-20260101 at high effort/);
  }
  assert.equal(rate({ model: 'opus', currentModel: 'claude-opus-5-5-20260101', effort: 'medium' }).state, 'strong');
  assert.equal(rate({ currentModel: 'claude-sonnet-5-6-20260101', effort: 'high' }).state, 'unrated');
  assert.equal(rate({ currentModel: 'claude-sonnet-5-5-2026', effort: 'high' }).state, 'unrated');
});

test('unmeasured settings show as not rated, not weak', () => {
  for (const session of [{ model: 'opusplan' }, { model: 'fable', effort: 'low' }, { currentModel: 'claude-unknown-9' }]) {
    const s = rate(session);
    assert.equal(s.state, 'unrated');
    assert.equal(s.marker, 'not rated');
    assert.match(s.text, /has not rated/);
  }
  assert.equal(queenRating({ agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, ratings, catalog()).state, 'unrated');
});

test('an unset or Default model is flagged as unknown', () => {
  for (const model of [null, '', 'default', 'Default']) {
    const s = rate({ model });
    assert.deepEqual([s.state, s.marker], ['unknown', 'model unknown']);
  }
});

test('a rated setting under the floor is flagged even when it is the agent\'s best', () => {
  const s = queenRating({ agent: 'codex', model: 'gpt-6-luna', effort: 'high' }, ratings, catalog());
  assert.deepEqual([s.state, s.marker], ['weak', 'rated 15 < 55']);
  assert.match(s.text, /below the queen minimum of 55/);
});

test('Terra rows never set the bar', () => {
  const s = queenRating({ agent: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh' }, queenRatingsFor([...queenFrontRows(), { agent: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh', quality: 70, usd: 3, minutes: 30 }]), catalog());
  assert.equal(s.state, 'strong');
});

test('agents the host does not measure are never flagged', () => {
  assert.equal(queenRating({ agent: 'gemini', model: null }, ratings, catalog()), null);
  assert.equal(rate({ model: 'sonnet' }, null), null);
});
