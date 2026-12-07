import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGraph } from '../server/bead-model.js';
import { staleHandoverLinks, syncHandoverLinks } from '../server/handover-links.js';
import { fixture } from './ownership.test.mjs';

const pr = (n) => `https://github.com/example/repo/pull/${n}`;

function handover({ oldLive = false, oldLinks = [pr(42), pr(99)], newLinks = [], evidence = [pr(42)] } = {}) {
  const f = fixture(5);
  f.live.a.status = 'in_progress';
  f.live.a.assignee = 'aw:new';
  f.live.a.metadata = { ...f.live.a.metadata, hive_evidence: evidence.map((url) => ({ label: 'PR', kind: 'pr', url })) };
  f.rt.snapshots.graph = buildGraph(Object.values(f.live));
  f.rt.metadata.mutate((d) => {
    d.workerLaunches.w1 = { id: 'w1', cellId: 'cell', beadId: 'a', role: 'worker', sessionId: 'old', state: 'launched' };
    d.bindings.cell = [{ id: 'b1', sessionId: 'new', beadId: 'a', role: 'worker', active: true }, { id: 'b0', sessionId: 'old', beadId: 'a', role: 'worker', active: false }];
  });
  f.board.set('new', { sessionId: 'new', taskId: 'task', status: 'idle' });
  f.board.set('old', { sessionId: 'old', taskId: 'task', status: oldLive ? 'working' : 'idle', dormant: !oldLive });
  const links = { old: oldLinks.map((url) => ({ type: 'pr', url })), new: newLinks.map((url) => ({ type: 'pr', url })) };
  f.links = links;
  f.host.links = { get: (sid) => links[sid] || [] };
  f.sent = [];
  f.host.deliver = async (sid, text) => { f.sent.push({ sid, text }); return { mode: 'live' }; };
  f.sync = () => syncHandoverLinks(f.rt, f.host);
  return f;
}

test('a handover tells the new holder to link only the cell’s PRs from the earlier holder, once', async () => {
  const f = handover();
  await f.sync();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].sid, 'new');
  assert.ok(f.sent[0].text.includes(pr(42)));
  assert.ok(!f.sent[0].text.includes(pr(99)));
  assert.match(f.sent[0].text, /set_links\(\{ scope: "session"/);
  await f.sync();
  assert.equal(f.sent.length, 1);
});

test('a live earlier holder is asked to remove only the moved PR link, and only after the new holder has linked it', async () => {
  const f = handover({ oldLive: true });
  await f.sync();
  assert.deepEqual(f.sent.map((m) => m.sid), ['new']);
  await f.sync();
  assert.equal(f.sent.length, 1);
  f.links.new = [{ type: 'pr', url: pr(42) }];
  await f.sync();
  const toOld = f.sent.filter((m) => m.sid === 'old');
  assert.equal(toOld.length, 1);
  assert.match(toOld[0].text, /remove_links/);
  assert.ok(toOld[0].text.includes(pr(42)) && !toOld[0].text.includes(pr(99)));
  await f.sync();
  assert.equal(f.sent.length, 2);
});

test('a failed holder notice is retried and never triggers removal from the earlier holder', async () => {
  const f = handover({ oldLive: true });
  f.host.deliver = async (sid, text) => { f.sent.push({ sid, text }); return { mode: 'error', error: 'down' }; };
  await f.sync();
  await f.sync();
  assert.deepEqual(f.sent.map((m) => m.sid), ['new', 'new']);
  assert.deepEqual(f.links.old.map((l) => l.url), [pr(42), pr(99)]);
});

test('a dormant earlier holder is asked to remove the link once it is live, and a failed removal notice is retried', async () => {
  const f = handover({ newLinks: [pr(42)] });
  await f.sync();
  assert.equal(f.sent.length, 0);
  Object.assign(f.board.get('old'), { dormant: false, status: 'working' });
  f.host.deliver = async (sid, text) => { f.sent.push({ sid, text }); return { mode: 'error', error: 'down' }; };
  await f.sync();
  f.host.deliver = async (sid, text) => { f.sent.push({ sid, text }); return { mode: 'live' }; };
  await f.sync();
  await f.sync();
  assert.deepEqual(f.sent.map((m) => m.sid), ['old', 'old']);
  f.links.old = [{ type: 'pr', url: pr(99) }];
  await f.sync();
  assert.equal(f.sent.length, 2);
});

test('an earlier holder that goes dormant during another delivery in the same pass is not mailed', async () => {
  const f = handover({ oldLive: true, oldLinks: [pr(42), pr(43)], newLinks: [pr(43)], evidence: [pr(42), pr(43)] });
  f.host.deliver = async (sid, text) => {
    f.sent.push({ sid, text });
    Object.assign(f.board.get('old'), { dormant: true, status: 'idle' });
    return { mode: 'live' };
  };
  await f.sync();
  assert.deepEqual(f.sent.map((m) => m.sid), ['new']);
  Object.assign(f.board.get('old'), { dormant: false, status: 'working' });
  f.host.deliver = async (sid, text) => { f.sent.push({ sid, text }); return { mode: 'live' }; };
  await f.sync();
  assert.deepEqual(f.sent.map((m) => m.sid), ['new', 'old']);
  assert.ok(f.sent[1].text.includes(pr(43)) && !f.sent[1].text.includes(pr(42)));
});

test('a PR the earlier holder still needs for another cell is attached to the new holder but not removed from the earlier one', async () => {
  const f = handover({ oldLive: true });
  f.live.b.status = 'in_progress';
  f.live.b.assignee = 'aw:old';
  f.live.b.metadata = { ...f.live.b.metadata, hive_evidence: [{ label: 'PR', url: pr(42) }] };
  f.rt.snapshots.graph = buildGraph(Object.values(f.live));
  await f.sync();
  assert.deepEqual(f.sent.map((m) => m.sid), ['new']);
  f.links.new = [{ type: 'pr', url: pr(42) }];
  await f.sync();
  assert.equal(f.sent.length, 1);
});

test('no notice when the holder already has the link and the earlier holder is dormant, or the PR belongs to no evidence', async () => {
  const linked = handover({ newLinks: [pr(42)] });
  await linked.sync();
  assert.equal(linked.sent.length, 0);
  const unrelated = handover({ evidence: [pr(7)] });
  await unrelated.sync();
  assert.equal(unrelated.sent.length, 0);
});

test('a PR associated with the cell through PR tracking counts as the cell’s PR', async () => {
  const f = handover({ evidence: [] });
  f.rt.metadata.mutate((d) => { d.prLabels = { k: { url: pr(42), associations: [{ cellId: 'cell', beadId: 'a', kind: 'session' }] } }; });
  assert.deepEqual(staleHandoverLinks(f.rt, f.host).map((s) => [s.from, s.holder, s.url]), [['old', 'new', pr(42)]]);
});

test('a failed notice is retried and a new holder gets its own notice', async () => {
  const f = handover();
  f.host.deliver = async (sid, text) => { f.sent.push({ sid, text }); return { mode: 'error', error: 'down' }; };
  await f.sync();
  f.host.deliver = async (sid, text) => { f.sent.push({ sid, text }); return { mode: 'live' }; };
  await f.sync();
  await f.sync();
  assert.equal(f.sent.length, 2);
  f.live.a.assignee = 'aw:third';
  f.rt.snapshots.graph = buildGraph(Object.values(f.live));
  f.board.set('third', { sessionId: 'third', taskId: 'task', status: 'idle' });
  f.rt.metadata.mutate((d) => { d.workerLaunches.w2 = { id: 'w2', cellId: 'cell', beadId: 'a', role: 'worker', sessionId: 'new', state: 'launched' }; });
  await f.sync();
  assert.deepEqual(f.sent.slice(2).map((m) => m.sid), ['third']);
});

test('no notice for a closed or unclaimed cell, or an archived holder', async () => {
  for (const change of [(f) => { f.live.a.status = 'closed'; }, (f) => { f.live.a.status = 'open'; f.live.a.assignee = null; }, (f) => { f.board.get('new').archived = true; }]) {
    const f = handover();
    change(f);
    f.rt.snapshots.graph = buildGraph(Object.values(f.live));
    await f.sync();
    assert.equal(f.sent.length, 0);
  }
});
