import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SUBCLUSTERS, MIN_CELLS_TO_SPLIT, reorgScope, scopeFingerprint, validatePlan, checkPlan, planChanges, previewBeads,
  compareProposals, describeChanges, samePlan, ghostId, baseOf, rebasePlan, livePlan,
} from '../public/reorganise-plan.js';

const node = (id, parentId, extra = {}) => ({ id, parentId, kind: 'work', status: 'open', title: id, ...extra });
const ws = (id, parentId, extra = {}) => node(id, parentId, { kind: 'workstream', ...extra });

function fixture(cellCount = 8) {
  const beads = {
    root: node('root', null, { kind: 'goal' }),
    head: ws('head', 'root', { title: 'Head' }),
    ui: ws('ui', 'head', { title: 'UI' }),
    deep: ws('deep', 'ui', { title: 'Deep' }),
    old: ws('old', 'head', { title: 'Old' }),
    done: node('done', 'old', { status: 'closed' }),
    other: ws('other', 'root'),
    elsewhere: node('elsewhere', 'other'),
  };
  const homes = ['head', 'ui', 'deep', 'old'];
  for (let i = 1; i <= cellCount; i += 1) beads[`c${i}`] = node(`c${i}`, homes[i % homes.length]);
  return beads;
}

const ids = (n, from = 1) => Array.from({ length: n }, (_, i) => `c${from + i}`);

test('the scope is every open work cell and open cluster under the head, closed work left out', () => {
  const scope = reorgScope(fixture(), 'head');
  assert.deepEqual(scope.clusters.map((c) => c.id).sort(), ['deep', 'old', 'ui']);
  assert.deepEqual(scope.cells.map((c) => c.id).sort(), ids(8).sort());
  assert.equal(scope.cells.some((c) => c.id === 'done' || c.id === 'elsewhere'), false);
  assert.equal(reorgScope(fixture(), 'c1'), null);
});

test('the fingerprint changes when the structure changes, not when a cell is claimed', () => {
  const beads = fixture();
  const before = scopeFingerprint(reorgScope(beads, 'head'));
  assert.equal(scopeFingerprint(reorgScope({ ...beads, c1: { ...beads.c1, status: 'in_progress', assignee: 'aw:x' } }, 'head')), before);
  assert.notEqual(scopeFingerprint(reorgScope({ ...beads, c1: { ...beads.c1, parentId: 'old' } }, 'head')), before);
  assert.notEqual(scopeFingerprint(reorgScope({ ...beads, c9: node('c9', 'head') }, 'head')), before);
  assert.notEqual(scopeFingerprint(reorgScope({ ...beads, c1: { ...beads.c1, status: 'closed' } }, 'head')), before);
  assert.notEqual(scopeFingerprint(reorgScope({ ...beads, ui: { ...beads.ui, title: 'Renamed' } }, 'head')), before);
});

test('a valid split keeps, renames, creates and removes sub-clusters', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'head');
  const out = checkPlan(beads, scope, {
    summary: 'Split by surface',
    clusters: [
      { id: 'ui', title: 'Interface', rationale: 'Screens', cells: ids(3) },
      { id: 'deep', title: 'Deep', rationale: 'Internals', cells: ids(3, 4) },
      { title: 'Docs', rationale: 'Writing', cells: ['c7', 'c8'] },
    ],
    ungrouped: [],
  });
  assert.equal(out.ok, true, out.errors.join(' '));
  const { changes } = out;
  assert.deepEqual(changes.creates.map((c) => c.title), ['Docs']);
  assert.deepEqual(changes.renames, [{ id: 'ui', from: 'UI', to: 'Interface' }]);
  assert.deepEqual(changes.removes.map((r) => r.id), ['old']);
  assert.ok(changes.reparents.some((r) => r.id === 'deep' && r.to === 'head' && r.cluster));
  for (const r of changes.reparents.filter((x) => !x.cluster)) assert.notEqual(beads[r.id].parentId, r.to);
  assert.equal(describeChanges(changes), `adds 1 sub-cluster, renames 1, removes 1, moves ${changes.reparents.filter((r) => !r.cluster).length} cells.`);
});

test(`no more than ${MAX_SUBCLUSTERS} sub-clusters`, () => {
  const beads = fixture(14);
  const scope = reorgScope(beads, 'head');
  const clusters = Array.from({ length: 7 }, (_, i) => ({ title: `G${i}`, rationale: 'r', cells: [`c${i * 2 + 1}`, `c${i * 2 + 2}`] }));
  const out = validatePlan(scope, { summary: 's', clusters, ungrouped: [] });
  assert.equal(out.ok, false);
  assert.match(out.errors.join(' '), /At most 6 sub-clusters/);
  const six = validatePlan(scope, { summary: 's', clusters: clusters.slice(0, 6), ungrouped: ['c13', 'c14'] });
  assert.equal(six.ok, true, six.errors.join(' '));
});

test(`a cluster with fewer than ${MIN_CELLS_TO_SPLIT} open cells is not split`, () => {
  const beads = fixture(MIN_CELLS_TO_SPLIT - 1);
  const scope = reorgScope(beads, 'head');
  const split = validatePlan(scope, { summary: 's', clusters: [{ title: 'A', rationale: 'r', cells: ['c1', 'c2'] }, { title: 'B', rationale: 'r', cells: ['c3', 'c4'] }], ungrouped: ['c5'] });
  assert.equal(split.ok, false);
  assert.match(split.errors.join(' '), /split only from 6/);
  const flat = checkPlan(beads, scope, { summary: 'Keep it flat', clusters: [], ungrouped: ids(5) });
  assert.equal(flat.ok, true, flat.errors?.join(' '));
  assert.deepEqual(flat.changes.removes.map((r) => r.id).sort(), ['deep', 'old', 'ui']);
  assert.equal(validatePlan(reorgScope(fixture(MIN_CELLS_TO_SPLIT), 'head'), { summary: 's', clusters: [{ title: 'A', rationale: 'r', cells: ids(3) }, { title: 'B', rationale: 'r', cells: ids(3, 4) }] }).ok, true);
});

test('every open cell is placed exactly once, and only cells in scope', () => {
  const scope = reorgScope(fixture(), 'head');
  const twice = validatePlan(scope, { summary: 's', clusters: [{ title: 'A', rationale: 'r', cells: ids(4) }, { title: 'B', rationale: 'r', cells: ids(5, 4) }], ungrouped: [] });
  assert.match(twice.errors.join(' '), /c4 is placed twice/);
  const missing = validatePlan(scope, { summary: 's', clusters: [{ title: 'A', rationale: 'r', cells: ids(4) }, { title: 'B', rationale: 'r', cells: ids(3, 5) }], ungrouped: [] });
  assert.match(missing.errors.join(' '), /missing: c8/);
  const foreign = validatePlan(scope, { summary: 's', clusters: [], ungrouped: [...ids(8), 'elsewhere', 'done', 'ui'] });
  assert.match(foreign.errors.join(' '), /"elsewhere" in ungrouped is not an open work cell/);
  assert.match(foreign.errors.join(' '), /"done" in ungrouped/);
  assert.match(foreign.errors.join(' '), /"ui" in ungrouped/);
});

test('sub-clusters need a title, a rationale, two cells, a real id and distinct names', () => {
  const scope = reorgScope(fixture(), 'head');
  const out = validatePlan(scope, {
    summary: 'line\nbreak',
    clusters: [
      { id: 'other', title: 'A', rationale: 'r', cells: ['c1'] },
      { title: 'a', rationale: '', cells: ids(7, 2) },
      { title: 'Bad\n"close x"', rationale: 'r', cells: [] },
    ],
  });
  const text = out.errors.join(' ');
  assert.match(text, /summary must be one line/);
  assert.match(text, /keeps "other", which is not an open cluster/);
  assert.match(text, /holds 1 cell\(s\)/);
  assert.match(text, /both called "a"/);
  assert.match(text, /needs a one-line rationale/);
  assert.match(text, /title must be one line/);
  assert.equal(validatePlan(scope, { summary: 's', clusters: [{ title: 'Only', rationale: 'r', cells: ids(8) }] }).ok, false);
});

test('a removed cluster is not closed while open work outside the plan is under it', () => {
  const beads = fixture();
  beads.shut = ws('shut', 'old', { status: 'closed' });
  beads.straggler = node('straggler', 'shut');
  const scope = reorgScope(beads, 'head');
  const out = checkPlan(beads, scope, { summary: 's', clusters: [{ id: 'ui', title: 'UI', rationale: 'r', cells: ids(4) }, { id: 'deep', title: 'Deep', rationale: 'r', cells: ids(4, 5) }] });
  assert.equal(out.ok, false);
  assert.match(out.errors.join(' '), /"Old" cannot be removed/);
});

test('nested removed clusters close before their parents, and closed work stays put', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'head');
  const { changes } = checkPlan(beads, scope, { summary: 's', clusters: [{ id: 'old', title: 'Old', rationale: 'r', cells: ids(4) }, { title: 'New', rationale: 'r', cells: ids(4, 5) }] });
  assert.deepEqual(changes.removes.map((r) => r.id), ['deep', 'ui']);
  assert.equal(changes.reparents.some((r) => r.id === 'done'), false);
});

test('the preview applies the plan to a copy of the beads', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'head');
  const { plan } = validatePlan(scope, { summary: 's', clusters: [{ id: 'old', title: 'Legacy', rationale: 'r', cells: ids(4) }, { title: 'New', rationale: 'Fresh', cells: ids(4, 5) }] });
  const { beads: shown, changes } = previewBeads(beads, scope, plan);
  assert.equal(beads.old.title, 'Old');
  assert.equal(shown.old.title, 'Legacy');
  assert.equal(shown.old.renamed, 'Old');
  assert.equal(shown[ghostId('n1')].title, 'New');
  assert.equal(shown[ghostId('n1')].ghost, true);
  assert.equal(shown.c5.parentId, ghostId('n1'));
  assert.equal(shown.ui, undefined);
  assert.equal(shown.deep, undefined);
  assert.equal(changes.removes.length, 2);
});

test('comparing two proposals names what differs', () => {
  const scope = reorgScope(fixture(), 'head');
  const a = validatePlan(scope, { summary: 'a', clusters: [{ title: 'Front', rationale: 'r', cells: ids(4) }, { title: 'Back', rationale: 'r', cells: ids(4, 5) }] }).plan;
  const b = validatePlan(scope, { summary: 'b', clusters: [{ title: 'Front', rationale: 'r', cells: ids(3) }, { title: 'Back', rationale: 'r', cells: ids(3, 4) }, { title: 'Docs', rationale: 'r', cells: ['c7', 'c8'] }] }).plan;
  const lines = compareProposals(scope, a, b);
  assert.deepEqual(lines, ['A has 2 sub-clusters; B has 3.', 'Only B: Docs.', '3 of 8 cells land in differently named places.']);
  assert.equal(samePlan(a, a), true);
  assert.equal(samePlan(a, b), false);
});

test('a rebase with no edits is the proposal itself and not stale', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'head');
  const { plan } = validatePlan(scope, { summary: 's', clusters: [{ id: 'ui', title: 'UI', rationale: 'r', cells: ids(4) }, { title: 'New', rationale: 'r', cells: ids(4, 5) }] });
  const out = rebasePlan(baseOf(scope), plan, beads);
  assert.equal(out.changed, false);
  assert.equal(out.stale, false);
  assert.deepEqual(out.plan, plan);
});

test('a little drift rebases quietly; a quarter of the cells or any cluster change marks it stale', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'head');
  const base = baseOf(scope);
  const { plan } = validatePlan(scope, { summary: 's', clusters: [{ id: 'ui', title: 'UI', rationale: 'r', cells: ids(4) }, { title: 'New', rationale: 'r', cells: ids(4, 5) }] });
  const one = rebasePlan(base, plan, { ...beads, c9: node('c9', 'head') });
  assert.equal(one.changed, true);
  assert.equal(one.stale, false);
  assert.deepEqual(one.plan.clusters.at(-1), { key: 'unsorted', title: 'Unsorted', rationale: 'Work added, or left without a place, while comparing.', cells: ['c9'] });
  const two = rebasePlan(base, plan, { ...beads, c9: node('c9', 'head'), c10: node('c10', 'head') });
  assert.equal(two.stale, true);
  const renamed = rebasePlan(base, plan, { ...beads, ui: { ...beads.ui, title: 'Screens' } });
  assert.equal(renamed.stale, true);
  assert.equal(renamed.plan.clusters[0].title, 'Screens');
  const added = livePlan({ ...beads, mine: ws('mine', 'head', { title: 'Mine' }) }, base, plan);
  assert.equal(added.ok, true, added.errors?.join(' '));
  assert.ok(added.plan.clusters.some((c) => c.id === 'mine'));
  assert.equal(added.changes.removes.some((r) => r.id === 'mine'), false);
});

test('a sub-cluster the proposal removes but the human renamed while comparing is kept with its own cells', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'head');
  const base = baseOf(scope);
  const { plan } = validatePlan(scope, { summary: 's', clusters: [{ id: 'ui', title: 'UI', rationale: 'r', cells: ['c1', 'c2', 'c3', 'c4'] }, { title: 'New', rationale: 'r', cells: ['c5', 'c6', 'c7', 'c8'] }] });
  assert.ok(checkPlan(beads, scope, plan).changes.removes.some((r) => r.id === 'old'));
  const edited = { ...beads, old: { ...beads.old, title: 'Legacy' } };
  const out = livePlan(edited, base, plan);
  assert.equal(out.ok, true, out.errors?.join(' '));
  assert.equal(out.stale, true);
  const kept = out.plan.clusters.find((c) => c.id === 'old');
  assert.equal(kept.title, 'Legacy');
  assert.deepEqual(kept.cells.sort(), ['c3', 'c7']);
  assert.equal(out.plan.clusters.flatMap((c) => c.cells).filter((id) => id === 'c3' || id === 'c7').length, 2);
  assert.equal(out.changes.removes.some((r) => r.id === 'old'), false);
  assert.equal(out.changes.renames.some((r) => r.id === 'old'), false);
});

test('a cell added under a renamed or removed sub-cluster while comparing is placed once, in Unsorted', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'head');
  const base = baseOf(scope);
  const { plan } = validatePlan(scope, { summary: 's', clusters: [{ id: 'ui', title: 'UI', rationale: 'r', cells: ['c1', 'c2', 'c3', 'c4'] }, { title: 'New', rationale: 'r', cells: ['c5', 'c6', 'c7', 'c8'] }] });
  const placed = (out, id) => [...out.plan.clusters.flatMap((c) => c.cells), ...out.plan.ungrouped].filter((x) => x === id).length;
  const renamed = livePlan({ ...beads, old: { ...beads.old, title: 'Legacy' }, c9: node('c9', 'old') }, base, plan);
  assert.equal(renamed.ok, true, renamed.errors?.join(' '));
  assert.equal(placed(renamed, 'c9'), 1);
  assert.deepEqual(renamed.plan.clusters.find((c) => c.title === 'Unsorted').cells, ['c9']);
  assert.deepEqual(renamed.plan.clusters.find((c) => c.id === 'old').cells.sort(), ['c3', 'c7']);
  const gone = { ...beads, c1: { ...beads.c1, parentId: 'head' }, c5: { ...beads.c5, parentId: 'head' }, deep: { ...beads.deep, parentId: 'head' }, c9: node('c9', 'head') };
  delete gone.ui;
  const removed = livePlan(gone, base, plan);
  assert.equal(removed.ok, true, removed.errors?.join(' '));
  for (const id of ['c1', 'c5', 'c9']) assert.equal(placed(removed, id), 1, id);
  assert.deepEqual(removed.plan.clusters.find((c) => c.title === 'Unsorted').cells.sort(), ['c2', 'c3', 'c4', 'c9']);
});

test('a renamed sub-cluster keeps its cell even when the cell\'s planned destination was removed', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'head');
  const { plan } = validatePlan(scope, { summary: 's', clusters: [{ id: 'ui', title: 'UI', rationale: 'r', cells: ['c1', 'c2', 'c3', 'c4'] }, { title: 'New', rationale: 'r', cells: ['c5', 'c6', 'c7', 'c8'] }] });
  const edited = { ...beads, old: { ...beads.old, title: 'Legacy' }, c1: { ...beads.c1, parentId: 'head' }, c5: { ...beads.c5, parentId: 'head' }, deep: { ...beads.deep, parentId: 'head' } };
  delete edited.ui;
  const out = livePlan(edited, baseOf(scope), plan);
  assert.equal(out.ok, true, out.errors?.join(' '));
  const all = [...out.plan.clusters.flatMap((c) => c.cells), ...out.plan.ungrouped];
  assert.equal(all.filter((id) => id === 'c3').length, 1);
  assert.deepEqual(out.plan.clusters.find((c) => c.id === 'old').cells.sort(), ['c3', 'c7']);
  assert.equal(new Set(all).size, all.length);
});

test('moving an existing sub-cluster while comparing marks the proposal stale', () => {
  const beads = fixture();
  const scope = reorgScope(beads, 'head');
  const { plan } = validatePlan(scope, { summary: 's', clusters: [{ id: 'ui', title: 'UI', rationale: 'r', cells: ids(4) }, { title: 'New', rationale: 'r', cells: ids(4, 5) }] });
  const out = rebasePlan(baseOf(scope), plan, { ...beads, deep: { ...beads.deep, parentId: 'head' } });
  assert.deepEqual(out.drift.clustersMoved, ['deep']);
  assert.equal(out.stale, true);
});

test('a flat proposal keeps added cells ungrouped', () => {
  const beads = fixture(5);
  const scope = reorgScope(beads, 'head');
  const { plan } = validatePlan(scope, { summary: 'flat', clusters: [], ungrouped: ids(5) });
  const out = livePlan({ ...beads, c9: node('c9', 'ui') }, baseOf(scope), plan);
  assert.equal(out.ok, true, out.errors?.join(' '));
  assert.deepEqual(out.plan.clusters, []);
  assert.ok(out.plan.ungrouped.includes('c9'));
});
