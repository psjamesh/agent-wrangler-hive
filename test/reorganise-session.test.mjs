import test from 'node:test';
import assert from 'node:assert/strict';
import { pickupFixture } from './helpers/pickup.mjs';
import { fakeRestructure } from './helpers/reorganise.mjs';
import { startReorganise, reviseReorganise, cancelReorganise, applyReorganiseRound, reconcileReorganise, pendingRound, COMPARISON_MS } from '../server/reorganise.js';
import { pickProposalModel } from '../server/reorganise-model.js';
import { humanAnswer, reconcileRequests } from '../server/requests.js';

const A = {
  summary: 'By layer',
  clusters: [{ id: 'ui', title: 'Interface' }, { key: 'storage', parent: 'ws', title: 'Storage', rationale: 'Data' }],
  moves: ['b', 'c3', 'c4'].map(id => ({ id, to: '~reorg:storage' })),
};
const B = {
  summary: 'By stage',
  clusters: [
    { key: 'now', parent: 'ws', title: 'Now', rationale: 'Started' },
    { key: 'later', parent: 'ws', title: 'Later', rationale: 'Not started' },
  ],
  moves: ['a', 'b', 'c1', 'c2', 'c3', 'c4'].map((id, i) => ({ id, to: i < 3 ? '~reorg:now' : '~reorg:later' })),
};
function fixture({ replies = [JSON.stringify({ A, B })] } = {}) {
  const f = pickupFixture();
  const { live } = f;
  const raw = (id, parentId, extra = {}) => ({ id, title: id, status: 'open', updated_at: 'r1', metadata: { hive_kind: 'work' }, dependencies: [{ issue_id: id, depends_on_id: parentId, type: 'parent-child' }], ...extra });
  live.ws.title = 'Head';
  live.ui = raw('ui', 'ws', { title: 'UI', issue_type: 'epic', metadata: { hive_kind: 'workstream' } });
  for (let i = 1; i <= 4; i += 1) live[`c${i}`] = raw(`c${i}`, i % 2 ? 'ui' : 'ws');
  f.rt.metadata.mutate((d) => Object.assign(d, { requests: {}, threads: {}, conversation: {}, reorganise: {}, beadLayout: {}, arrangeAspect: {}, archived: {}, inbox: {} }));
  fakeRestructure(f);
  f.headless = [];
  const queue = [...replies];
  f.host.version = '2.6.0';
  f.host.schema = { z: null };
  f.host.agents = {
    list: async () => [
      { id: 'claude', available: true, capabilities: { headless: true }, efforts: [{ value: 'low' }, { value: 'medium' }], models: [{ value: 'haiku', efforts: ['low', 'medium'], background: true }, { value: 'opus', efforts: ['medium'] }] },
      { id: 'codex', available: true, capabilities: { headless: true }, efforts: [{ value: 'medium' }], models: [{ value: 'gpt-6-terra', efforts: ['medium'] }, { value: 'gpt-6.1-sol', efforts: ['medium'] }] },
      { id: 'agy', available: true, capabilities: {}, models: [{ value: 'g', efforts: ['medium'] }] },
    ],
    front: async (opts) => {
      f.frontOptions = opts;
      return { read: '2026-12-01', front: [
        { agent: 'claude', model: 'haiku', effort: 'low', quality: 40, usd: 0.1 },
        { agent: 'codex', model: 'gpt-6-terra', effort: 'medium', quality: 70, usd: 0.2 },
        { agent: 'claude', model: 'opus', effort: 'medium', quality: 80, usd: 1.2 },
        { agent: 'codex', model: 'gpt-6.1-sol', effort: 'medium', quality: 75, usd: 0.6 },
      ] };
    },
    headless: async (args) => {
      f.headless.push(args);
      return { text: queue.length ? queue.shift() : JSON.stringify({ A, B }), liveSessionId: 'x', agent: args.agent, model: args.model, error: null };
    },
  };
  return f;
}

async function ready(f) {
  await f.rt.snapshots.refresh();
  const out = startReorganise(f.rt, f.host, { cellId: 'cell', headId: 'ws' });
  await pendingRound(out.roundId);
  return f.doc().reorganise.cell.ws;
}

const requestOf = (f, s) => f.doc().requests[s.rounds.at(-1).requestId];

test('the model comes from the front over headless agents, never Terra', async () => {
  const f = fixture();
  const choice = await pickProposalModel(f.host);
  assert.deepEqual(f.frontOptions, { agents: ['claude', 'codex'], excludeModels: ['gpt-6-terra'] });
  assert.deepEqual(choice, { agent: 'codex', model: 'gpt-6.1-sol', effort: 'medium', source: 'front', read: '2026-12-01' });
  f.host.agents.front = async () => ({ front: [] });
  assert.deepEqual(await pickProposalModel(f.host), { agent: 'claude', model: 'haiku', source: 'background' });
});

test('ready proposals ask the human to choose in a timed request', async () => {
  const f = fixture();
  const before = Date.now();
  const s = await ready(f);
  const round = s.rounds[0];
  assert.equal(round.state, 'ready');
  assert.deepEqual(Object.keys(round.proposals), ['A', 'B']);
  assert.deepEqual(round.base.cells.map((c) => c.id).sort(), ['a', 'b', 'c1', 'c2', 'c3', 'c4']);
  assert.equal(f.headless.length, 1);
  assert.equal(f.headless[0].model, 'gpt-6.1-sol');
  assert.match(f.headless[0].stdin, /"open_cells"/);
  const req = requestOf(f, s);
  assert.equal(req.state, 'open');
  assert.equal(req.audience, 'human');
  assert.equal(req.requesterSessionId, null);
  assert.deepEqual(req.options.map((o) => o.id), ['original', 'a', 'b']);
  assert.ok(req.expiresAt >= before + COMPARISON_MS && req.expiresAt <= Date.now() + COMPARISON_MS);
  assert.match(req.title, /Choose a reorganisation for Head/);
  assert.equal(f.live.c1.dependencies[0].depends_on_id, 'ui');
});

test('answering the request with A applies it; the map then has nothing left to confirm', async () => {
  const f = fixture();
  const s = await ready(f);
  const req = requestOf(f, s);
  await humanAnswer(f.rt, f.host, { request_id: req.id, option_id: 'a', receipt: 'r1', revision: req.revision, route_revision: req.routeRevision });
  assert.equal(f.doc().requests[req.id].delivery.state, 'delivered');
  reconcileReorganise(f.rt, f.host);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(f.doc().reorganise.cell, undefined);
  assert.equal(f.graph().beads.ui.title, 'Interface');
  assert.equal(f.graph().beads.c3.parentId, Object.values(f.graph().beads).find((b) => b.title === 'Storage').id);
});

test('an expired request keeps the original and changes nothing', async () => {
  const f = fixture();
  const s = await ready(f);
  const before = structuredClone(f.live);
  const req = requestOf(f, s);
  f.rt.metadata.mutate((d) => { d.requests[req.id].expiresAt = Date.now() - 1; });
  reconcileRequests(f.rt, f.host);
  assert.equal(f.doc().requests[req.id].resolution.reason, 'expired');
  reconcileReorganise(f.rt, f.host);
  assert.equal(f.doc().reorganise.cell, undefined);
  assert.deepEqual(f.live, before);
});

test('confirming on the map answers the request, which then cannot be answered again', async () => {
  const f = fixture();
  const s = await ready(f);
  const req = requestOf(f, s);
  const out = await applyReorganiseRound(f.rt, f.host, { cellId: 'cell', headId: 'ws', roundId: s.rounds[0].id, side: 'B' });
  assert.equal(out.applied, true);
  const after = f.doc().requests[req.id];
  assert.equal(after.state, 'answered');
  assert.equal(after.answer.optionId, 'b');
  assert.equal(after.answer.via, 'map');
  await assert.rejects(humanAnswer(f.rt, f.host, { request_id: req.id, option_id: 'a', receipt: 'r2', revision: req.revision, route_revision: req.routeRevision }), (err) => err.code === 'conflict');
  assert.ok(Object.values(f.graph().beads).some((b) => b.title === 'Later'));
});

test('a request answered before reconciliation wins over a later map Apply', async () => {
  for (const option of ['original', 'a']) {
    const f = fixture();
    const s = await ready(f);
    const before = structuredClone(f.live);
    const req = requestOf(f, s);
    await humanAnswer(f.rt, f.host, { request_id: req.id, option_id: option, receipt: 'r1', revision: req.revision, route_revision: req.routeRevision });
    await assert.rejects(applyReorganiseRound(f.rt, f.host, { cellId: 'cell', headId: 'ws', roundId: s.rounds[0].id, side: 'B' }), (err) => err.code === 'conflict' && /already answered/.test(err.message));
    assert.throws(() => cancelReorganise(f.rt, { cellId: 'cell', headId: 'ws' }), (err) => err.code === 'conflict');
    assert.throws(() => reviseReorganise(f.rt, f.host, { cellId: 'cell', headId: 'ws', feedback: 'Fewer groups' }), (err) => err.code === 'conflict');
    assert.deepEqual(f.live, before);
    assert.equal(f.doc().requests[req.id].answer.optionId, option);
    reconcileReorganise(f.rt, f.host);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.doc().reorganise.cell, undefined);
    assert.equal(Object.values(f.graph().beads).some((b) => b.title === 'Later'), false);
    assert.equal(Object.values(f.graph().beads).some((b) => b.title === 'Storage'), option === 'a');
  }
});

test('a map Apply after the deadline, or after the request closed, changes nothing', async () => {
  for (const close of ['deadline', 'resolved']) {
    const f = fixture();
    const s = await ready(f);
    const before = structuredClone(f.live);
    const req = requestOf(f, s);
    f.rt.metadata.mutate((d) => {
      const r = d.requests[req.id];
      if (close === 'deadline') r.expiresAt = Date.now() - 1;
      else Object.assign(r, { state: 'resolved', resolution: { reason: 'dismissed', by: 'human', at: Date.now() } });
    });
    await assert.rejects(applyReorganiseRound(f.rt, f.host, { cellId: 'cell', headId: 'ws', roundId: s.rounds[0].id, side: 'A' }), (err) => err.code === 'conflict' && /ended/.test(err.message));
    assert.deepEqual(f.live, before);
    assert.equal(f.doc().reorganise.cell.ws.rounds[0].handled, undefined);
    reconcileRequests(f.rt, f.host);
    reconcileReorganise(f.rt, f.host);
    assert.equal(f.doc().reorganise.cell, undefined);
    assert.deepEqual(f.live, before);
  }
});

test('the map claims the round and answers its request in one write, and a second Apply is refused', async () => {
  const f = fixture();
  const s = await ready(f);
  const req = requestOf(f, s);
  const first = applyReorganiseRound(f.rt, f.host, { cellId: 'cell', headId: 'ws', roundId: s.rounds[0].id, side: 'A' });
  const mid = f.doc();
  assert.equal(mid.requests[req.id].answer.optionId, 'a');
  assert.equal(mid.reorganise.cell.ws.rounds[0].handled.action, 'apply-A');
  await assert.rejects(applyReorganiseRound(f.rt, f.host, { cellId: 'cell', headId: 'ws', roundId: s.rounds[0].id, side: 'B' }), (err) => err.code === 'busy' || err.code === 'conflict');
  await first;
  assert.equal(Object.values(f.graph().beads).some((b) => b.title === 'Later'), false);
});

test('feedback, retry and cancel are refused while an apply is running, and the apply only clears its own session', async () => {
  const f = fixture();
  const s = await ready(f);
  const applying = applyReorganiseRound(f.rt, f.host, { cellId: 'cell', headId: 'ws', roundId: s.rounds[0].id, side: 'A' });
  assert.throws(() => reviseReorganise(f.rt, f.host, { cellId: 'cell', headId: 'ws', feedback: 'Fewer groups' }), (err) => err.code === 'busy');
  assert.throws(() => reviseReorganise(f.rt, f.host, { cellId: 'cell', headId: 'ws', roundId: s.rounds[0].id }), (err) => err.code === 'busy');
  assert.throws(() => cancelReorganise(f.rt, { cellId: 'cell', headId: 'ws' }), (err) => err.code === 'busy');
  assert.equal(f.doc().reorganise.cell.ws.rounds.length, 1);
  f.rt.metadata.mutate((d) => { d.reorganise.cell.ws.rounds.push({ id: 'later', state: 'ready', proposals: {}, base: s.rounds[0].base }); });
  await applying;
  assert.equal(f.doc().reorganise.cell.ws.rounds.at(-1).id, 'later');
  assert.equal(f.headless.length, 1);
});

test('an earlier round cannot be applied while a revised pair is being made', async () => {
  const f = fixture();
  const s = await ready(f);
  const before = structuredClone(f.live);
  const req = requestOf(f, s);
  f.rt.metadata.mutate((d) => { d.reorganise.cell.ws.rounds.push({ id: 'drafting', state: 'generating', base: s.rounds[0].base }); });
  await assert.rejects(applyReorganiseRound(f.rt, f.host, { cellId: 'cell', headId: 'ws', roundId: s.rounds[0].id, side: 'A' }), (err) => err.code === 'busy');
  assert.deepEqual(f.live, before);
  assert.equal(f.doc().requests[req.id].state, 'open');
});

test('cancelling on the map keeps the original and closes the request', async () => {
  const f = fixture();
  const s = await ready(f);
  const before = structuredClone(f.live);
  const req = requestOf(f, s);
  cancelReorganise(f.rt, { cellId: 'cell', headId: 'ws' });
  assert.equal(f.doc().requests[req.id].answer.optionId, 'original');
  assert.equal(f.doc().reorganise.cell, undefined);
  assert.deepEqual(f.live, before);
});

test('feedback from the request or the map makes a revised pair from the previous one', async () => {
  const f = fixture();
  const s = await ready(f);
  const req = requestOf(f, s);
  await humanAnswer(f.rt, f.host, { request_id: req.id, text: 'Fewer groups please', receipt: 'r3', revision: req.revision, route_revision: req.routeRevision });
  reconcileReorganise(f.rt, f.host);
  const second = f.doc().reorganise.cell.ws.rounds[1];
  assert.equal(second.feedback, 'Fewer groups please');
  await pendingRound(second.id);
  assert.match(f.headless[1].stdin, /"previous_proposals"/);
  assert.match(f.headless[1].stdin, /Fewer groups please/);
  assert.match(f.headless[1].prompt, /revised pair/);
  const s2 = f.doc().reorganise.cell.ws;
  assert.equal(s2.rounds.length, 2);
  const req2 = requestOf(f, s2);
  assert.equal(req2.state, 'open');
  assert.equal(req2.threadId, req.threadId);
  const out = reviseReorganise(f.rt, f.host, { cellId: 'cell', headId: 'ws', feedback: 'Group by owner', side: 'B' });
  assert.equal(f.doc().requests[req2.id].state, 'answered');
  await pendingRound(out.roundId);
  assert.match(f.headless[2].prompt, /looking at proposal B/);
  assert.equal(f.doc().reorganise.cell.ws.rounds.length, 3);
});

test('whole-hive organise uses a single call over the full hierarchy and the same request flow', async () => {
  const f = fixture();
  f.live.c1.status = 'deferred';
  f.live.c2.status = 'closed';
  f.live.c3.status = 'deferred';
  f.live.c3.metadata.hive_proposed = { at: '2026-01-01' };
  const newA = { ...A, moves: A.moves.filter(m => m.id !== 'c2') };
  const newB = { summary: 'Nest storage', clusters: [{ key: 'storage', parent: 'ui', title: 'Storage', rationale: 'Data' }] };
  f.host.agents.headless = async args => { f.headless.push(args); return { text: JSON.stringify({ A: newA, B: newB }) }; };
  await f.rt.snapshots.refresh();
  const launched = startReorganise(f.rt, f.host, { cellId: 'cell', headId: 'root' });
  await pendingRound(launched.roundId);
  const session = f.doc().reorganise.cell.root;
  const request = requestOf(f, session);
  assert.equal(request.state, 'open');
  assert.equal(request.beadId, null);
  assert.equal(f.headless.length, 1);
  const input = JSON.parse(f.headless[0].stdin);
  assert.equal(input.scope.kind, 'hive');
  assert.equal(input.open_cells.find(c => c.id === 'c1').status, 'deferred');
  assert.equal(input.open_cells.find(c => c.id === 'c3').status, 'proposed');
  assert.equal(input.open_cells.find(c => c.id === 'c2'), undefined);
  assert.equal(input.existing_sub_clusters.find(c => c.id === 'ui').parent, 'ws');
  await applyReorganiseRound(f.rt, f.host, { cellId: 'cell', headId: 'root', roundId: launched.roundId, side: 'B' });
  const storage = Object.values(f.graph().beads).find(b => b.title === 'Storage');
  assert.equal(storage.parentId, 'ui');
  assert.equal(f.graph().beads.c2.parentId, 'ws');
});

test('a small cluster can be organised, and an entirely empty scope has no proposal to make', async () => {
  const f = fixture();
  const noChange = { summary: 'Keep this layout' };
  f.host.agents.headless = async () => ({ text: JSON.stringify({ A: noChange, B: noChange }) });
  for (const id of ['a', 'b', 'c1', 'c2', 'c3', 'c4']) delete f.live[id];
  assert.equal((await ready(f)).rounds[0].state, 'ready');
  cancelReorganise(f.rt, { cellId: 'cell', headId: 'ws' });
  delete f.live.ui;
  await f.rt.snapshots.refresh();
  assert.throws(() => startReorganise(f.rt, f.host, { cellId: 'cell', headId: 'ws' }), (err) => err.code === 'refused' && /no active cells or clusters/.test(err.message));
});
test('a reply that breaks the rules is retried once with the problems listed', async () => {
  const f = fixture({ replies: [JSON.stringify({ A, B: { ...B, moves: [...B.moves, { id: 'c4', to: 'ui' }] } }), JSON.stringify({ A, B })] });
  const s = await ready(f);
  assert.equal(s.rounds[0].state, 'ready');
  assert.equal(s.rounds[0].attempts, 2);
  assert.match(f.headless[1].prompt, /distinct active work cell/);
});

test('A and B may be the same proposal', async () => {
  const f = fixture({ replies: [JSON.stringify({ A, B: A })] });
  const s = await ready(f);
  assert.equal(s.rounds[0].state, 'ready');
  assert.equal(s.rounds[0].attempts, 1);
});

test('two broken replies fail the round without asking the human', async () => {
  const bad = JSON.stringify({ A: { summary: 'Cycle', clusters: [{ id: 'ui', parent: 'ui' }] }, B });
  const f = fixture({ replies: [bad, bad] });
  const s = await ready(f);
  assert.equal(s.rounds[0].state, 'failed');
  assert.match(s.rounds[0].error, /create a cycle/);
  assert.equal(s.rounds[0].requestId, undefined);
  assert.deepEqual(f.doc().requests, {});
});

function mergeSettingsFixture() {
  const f = fixture();
  const cluster = (id, source) => ({
    ...structuredClone(f.live.ui), id, title: id,
    dependencies: [{ issue_id: id, depends_on_id: 'ws', type: 'parent-child' }],
    metadata: { hive_kind: 'workstream', ...(source ? { hive_pickup: { workerProfile: f.profile, auto: true } } : {}) },
  });
  f.live.ui.metadata.hive_pickup = { workerProfile: f.profile, auto: true };
  f.live.second = cluster('second', true);
  f.live.dest = cluster('dest', false);
  f.live.b.dependencies[0].depends_on_id = 'second';
  const merges = [{ from: 'ui', to: 'dest' }, { from: 'second', to: 'dest' }];
  return { f, combined: { summary: 'Merge both groups', merges }, separate: { summary: 'Merge the UI group', merges: merges.slice(0, 1) } };
}

for (const headId of ['root', 'ws']) {
  test(`${headId}: generation retries conflicting pickup settings and offers a compatible merge`, async () => {
    const { f, combined, separate } = mergeSettingsFixture();
    f.live.second.metadata.hive_pickup.auto = false;
    f.host.agents.headless = async args => {
      f.headless.push(args);
      return { text: JSON.stringify({ A: f.headless.length === 1 ? combined : separate, B: separate }) };
    };
    await f.rt.snapshots.refresh();
    const { roundId } = startReorganise(f.rt, f.host, { cellId: 'cell', headId });
    await pendingRound(roundId);
    const round = f.doc().reorganise.cell[headId].rounds[0];
    const input = JSON.parse(f.headless[0].stdin);
    const groups = id => input.existing_sub_clusters.find(c => c.id === id).pickup_groups;
    assert.notEqual(groups('ui').auto, groups('second').auto);
    assert.equal(groups('ui').workerProfile, groups('second').workerProfile);
    assert.doesNotMatch(f.headless[0].stdin, /fake-repo/);
    assert.match(f.headless[1].prompt, /conflicting pickup settings \(auto\)/);
    assert.deepEqual(round.proposals.A.merges, separate.merges);
    assert.equal(f.doc().requests[round.requestId].state, 'open');
  });
}

test('pickup settings changed during comparison leave both Apply routes unconsumed', async () => {
  const { f, combined, separate } = mergeSettingsFixture();
  f.host.agents.headless = async () => ({ text: JSON.stringify({ A: combined, B: separate }) });
  const session = await ready(f);
  const round = session.rounds[0];
  const req = requestOf(f, session);
  f.live.second.metadata.hive_pickup = { ...f.live.second.metadata.hive_pickup, auto: false };
  await f.rt.snapshots.refresh();

  const stale = err => err.code === 'stale' && /conflicting pickup settings/.test(err.message);
  await assert.rejects(applyReorganiseRound(f.rt, f.host, { cellId: 'cell', headId: 'ws', roundId: round.id, side: 'A' }), stale);
  await assert.rejects(humanAnswer(f.rt, f.host, { request_id: req.id, option_id: 'a', receipt: 'r1', revision: req.revision, route_revision: req.routeRevision }), stale);
  assert.equal(f.doc().requests[req.id].state, 'open');
  assert.equal(f.doc().reorganise.cell.ws.rounds[0].handled, undefined);
  assert.deepEqual(f.calls, []);
  const result = await applyReorganiseRound(f.rt, f.host, { cellId: 'cell', headId: 'ws', roundId: round.id, side: 'B' });
  assert.equal(result.applied, true);
  assert.equal(f.graph().beads.ui.status, 'closed');
  assert.equal(f.graph().beads.second.status, 'open');
});
