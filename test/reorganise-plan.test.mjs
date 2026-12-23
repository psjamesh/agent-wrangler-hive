import test from 'node:test';
import assert from 'node:assert/strict';
import { reorgScope, baseOf, checkPlan, livePlan, previewBeads, placedByPreview, newClusterId } from '../public/reorganise-plan.js';

const node = (id, parentId, kind = 'work', status = 'open') => ({ id, title: id, parentId, kind, status });
const fixture = () => Object.fromEntries([
  node('root', null, 'goal'), node('head', 'root', 'workstream'), node('peer', 'root', 'workstream'),
  node('old', 'head', 'workstream'), node('deep', 'old', 'workstream'), node('recurring', 'head', 'workstream'),
  node('closed', 'old', 'workstream', 'closed'), node('history', 'closed', 'work', 'closed'),
  node('w1', 'old', 'work', 'deferred'), node('w2', 'deep', 'work', 'proposed'),
  node('w3', 'head', 'work', 'in_progress'), node('w4', 'peer'),
].map((b) => [b.id, b]));
const plan = (fields = {}) => ({ summary: 'Group related work', ...fields });

test('whole-hive scope includes active cells at every level and omits closed history', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'root');
  assert.equal(scope.wholeHive, true);
  assert.deepEqual(scope.cells.map(c => [c.id, c.status]), [
    ['w2', 'proposed'], ['w1', 'deferred'], ['w3', 'in_progress'], ['w4', 'open'],
  ]);
  assert.deepEqual(scope.clusters.map(c => c.id), ['head', 'old', 'deep', 'recurring', 'peer']);
  assert.deepEqual(reorgScope(beads, 'head').cells.map(c => c.id), ['w2', 'w1', 'w3']);
  assert.equal(reorgScope(beads, 'w1'), null);
});

test('the same rules keep omitted nesting and empty recurring clusters in either scope', () => {
  const beads = fixture();
  for (const head of ['root', 'head']) {
    const scope = reorgScope(beads, head);
    const out = checkPlan(beads, scope, plan({ clusters: [{ id: 'old', title: 'Archive preparation' }] }));
    assert.ok(out.ok, out.errors.join(' '));
    const view = previewBeads(beads, out.changes);
    assert.equal(view.old.title, 'Archive preparation');
    assert.equal(view.deep, beads.deep);
    assert.equal(view.recurring, beads.recurring);
    assert.deepEqual([...placedByPreview(view, out.changes)], []);
  }
});

test('a merge moves active children, keeps nested groups intact and leaves closed history at the source', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'root');
  const out = checkPlan(beads, scope, plan({ merges: [{ from: 'old', to: 'peer' }] }));
  assert.ok(out.ok, out.errors.join(' '));
  const view = previewBeads(beads, out.changes);
  assert.equal(view.old.status, 'closed');
  assert.equal(view.deep.parentId, 'peer');
  assert.equal(view.w2.parentId, 'deep');
  assert.equal(view.w1.parentId, 'peer');
  assert.equal(view.closed, beads.closed);
  assert.equal(view.history, beads.history);
  assert.equal(view.recurring, beads.recurring);
  assert.deepEqual([...placedByPreview(view, out.changes)].sort(), ['deep', 'w1', 'w2']);
});

test('new clusters can be nested under existing or new parents, with parents created first', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'head');
  const outer = newClusterId('outer');
  const inner = newClusterId('inner');
  const out = checkPlan(beads, scope, plan({
    clusters: [
      { key: 'inner', parent: outer, title: 'Inner', rationale: 'Inner work' },
      { key: 'outer', parent: 'deep', title: 'Outer', rationale: 'Outer work' },
    ],
    moves: [{ id: 'w3', to: inner }],
  }));
  assert.ok(out.ok, out.errors.join(' '));
  assert.deepEqual(out.changes.creates.map(c => c.id), [outer, inner]);
  const view = previewBeads(beads, out.changes);
  assert.equal(view[outer].parentId, 'deep');
  assert.equal(view[inner].parentId, outer);
  assert.equal(view.w3.parentId, inner);
});

test('rejects cycles, empty merges, closed work, out-of-scope moves and work directly under the hive', () => {
  const beads = fixture();
  const root = reorgScope(beads, 'root');
  const head = reorgScope(beads, 'head');
  for (const [scope, fields, error] of [
    [root, { clusters: [{ id: 'old', parent: 'deep' }] }, /cycle/],
    [root, { clusters: [{ key: 'new', parent: 'old', title: 'Cycle', rationale: 'Test' }, { id: 'old', parent: newClusterId('new') }] }, /cycle/],
    [root, { merges: [{ from: 'recurring', to: 'old' }] }, /no active work/],
    [root, { merges: [{ from: 'old', to: 'deep' }] }, /cycle/],
    [root, { merges: [{ from: 'old', to: 'root' }] }, /surviving cluster/],
    [root, { moves: [{ id: 'history', to: 'old' }] }, /active work cell/],
    [root, { moves: [{ id: 'w1', to: 'root' }] }, /destination/],
    [root, { moves: [{ id: 'w1', to: 'old' }, { id: 'w1', to: 'peer' }] }, /distinct/],
    [head, { clusters: [{ id: 'old', parent: 'peer' }] }, /parent/],
    [head, { moves: [{ id: 'w4', to: 'head' }] }, /active work cell/],
    [head, { clusters: [{ id: 'old', title: 'line\nbreak' }] }, /one-line/],
  ]) {
    const out = checkPlan(beads, scope, plan(fields));
    assert.equal(out.ok, false, JSON.stringify(fields));
    assert.match(out.errors.join(' '), error);
  }
});

test('an active descendant under closed history prevents an incomplete merge', () => {
  const beads = fixture();
  beads.stranded = node('stranded', 'closed');
  const out = checkPlan(beads, reorgScope(beads, 'root'), plan({ merges: [{ from: 'old', to: 'peer' }] }));
  assert.match(out.errors.join(' '), /still contain active work/);
});

test('rebase preserves additions, manual moves and manual renames and rejects stale merge membership', () => {
  const beads = fixture();
  const base = baseOf(reorgScope(beads, 'root'));
  const raw = plan({ clusters: [{ id: 'deep', parent: 'peer', title: 'New name' }], moves: [{ id: 'w1', to: 'peer' }] });
  const checked = checkPlan(beads, reorgScope(beads, 'root'), raw);
  const merge = checkPlan(beads, reorgScope(beads, 'root'), plan({ merges: [{ from: 'old', to: 'peer' }] }));
  beads.deep.title = 'Manual name';
  beads.w1.parentId = 'head';
  beads.w5 = node('w5', 'old');
  const rebased = livePlan(beads, base, checked.plan);
  assert.ok(rebased.ok, rebased.errors.join(' '));
  assert.equal(rebased.stale, true);
  const view = previewBeads(beads, rebased.changes);
  assert.equal(view.deep.title, 'Manual name');
  assert.equal(view.deep.parentId, 'peer');
  assert.equal(view.w1.parentId, 'head');
  assert.equal(view.w5.parentId, 'old');
  const staleMerge = livePlan(beads, base, merge.plan);
  assert.equal(staleMerge.ok, false);
  assert.match(staleMerge.errors.join(' '), /merge changed/);
});

test('an old flat proposal must be regenerated before it can write', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'head');
  const out = livePlan(beads, baseOf(scope), { summary: 'Flat', clusters: [], ungrouped: ['w1', 'w2', 'w3'] });
  assert.equal(out.ok, false);
  assert.match(out.errors.join(' '), /previous organise format/);
});

test('projected pickup equality labels disable an incompatible merge in the preview', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'head');
  const raw = plan({ merges: [{ from: 'old', to: 'recurring' }, { from: 'deep', to: 'recurring' }] });
  beads.old.mergePickup = { workerProfile: 'same', auto: 'enabled' };
  beads.deep.mergePickup = { workerProfile: 'same', briefTemplate: 'a-template' };
  const compatible = checkPlan(beads, scope, raw);
  assert.ok(compatible.ok, compatible.errors.join(' '));
  beads.deep.mergePickup.auto = 'disabled';
  const out = livePlan(beads, baseOf(scope), compatible.plan);
  assert.equal(out.ok, false);
  assert.match(out.errors.join(' '), /"old" and "deep" have conflicting pickup settings \(auto\)/);
});
