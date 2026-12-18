import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutCell } from '../public/cell-layout.js';
import { layoutBase } from '../public/layout-base.js';
import { activeKids, drawnNow, reorganisedPlaces } from '../public/archive-layout.js';
import { hiddenWork } from '../public/region-visibility.js';
import { neighbour } from '../public/hex-layout.js';
import { reorgScope, baseOf, validatePlan, previewBeads, placedByPreview, isGhost, ghostId } from '../public/reorganise-plan.js';
import { planHide, pieces } from '../public/cell-move.js';
import { setLayoutStyle } from '../server/layout-style.js';
import { applyReorganisation } from '../server/reorganise-apply.js';
import { pickupFixture } from './helpers/pickup.mjs';
import { fakeRestructure } from './helpers/reorganise.mjs';

const at = (p) => `${p.q},${p.r}`;
const touching = (a, b) => [0, 1, 2, 3, 4, 5].some((d) => at(neighbour(a, d)) === at(b));

function kidsOf(beads) {
  const kids = new Map();
  for (const b of beads) {
    if (!kids.has(b.parentId)) kids.set(b.parentId, []);
    kids.get(b.parentId).push({ createdAt: '2026-01-01', ...b });
  }
  return kids;
}

const cluster = (id, parentId, createdAt = '2026-01-01') => ({ id, parentId, kind: 'workstream', createdAt });
const cells = (head, n) => Array.from({ length: n }, (_, i) => ({ id: `${head}-${i}`, parentId: head }));

function hubFixture(sizes = [3, 4, 2, 5, 3]) {
  const beads = [cluster('X', 'root')];
  sizes.forEach((n, i) => beads.push(cluster(`Y${i}`, 'X', `2026-01-0${i + 2}`), ...cells(`Y${i}`, n)));
  beads.push(cluster('T', 'root', '2026-02-01'), ...cells('T', 3));
  return beads;
}

function contacts(layout) {
  const ids = layout.order.filter((id) => layout.positions[id]);
  const heads = new Set(layout.groupHeads);
  const out = [];
  for (const a of ids) for (const b of ids) {
    if (a >= b || layout.parentHead[a] === layout.parentHead[b]) continue;
    if (touching(layout.positions[a], layout.positions[b]) && !(heads.has(a) && heads.has(b))) out.push([a, b]);
  }
  return out;
}

function assertHub(layout) {
  const ids = layout.order.filter((id) => layout.positions[id]);
  assert.equal(new Set(ids.map((id) => at(layout.positions[id]))).size, ids.length, 'every cell has its own hex');
  for (const [a, b] of contacts(layout)) assert.fail(`${a} and ${b} are in different groups and touch, but only cluster heads may`);
}

const hex = (p) => ({ q: p.q, r: p.r, s: -p.q - p.r });
const apart = (a, b) => Math.max(Math.abs(a.q - b.q), Math.abs(a.r - b.r), Math.abs(a.q + a.r - b.q - b.r));
const inLine = (ps) => ['q', 'r', 's'].some((axis) => new Set(ps.map((p) => hex(p)[axis])).size === 1);
const spokes = (layout, hub) => layout.groupHeads.filter((h) => layout.regionParents[h] === hub)
  .map((h) => [h, ...layout.order.filter((id) => id !== h && layout.parentHead[id] === h)].map((id) => layout.positions[id]));

test('hub and spokes puts sub-clusters around their cluster and keeps groups apart', () => {
  const layout = layoutCell({ kids: kidsOf(hubFixture()), rootId: 'root', style: 'hub' });
  const pos = layout.positions;
  for (let i = 0; i < 5; i += 1) assert.ok(touching(pos[`Y${i}`], pos.X), `Y${i} sits next to its cluster X`);
  for (const [head, state] of Object.entries(layout.attachments)) assert.equal(state.status, 'direct', `${head} is attached to its parent`);
  assertHub(layout);
  const family = layout.order.filter((id) => id !== 'T' && !id.startsWith('T-'));
  for (const t of ['T', 'T-0', 'T-1', 'T-2']) for (const id of family) assert.ok(!touching(pos[t], pos[id]) && at(pos[t]) !== at(pos[id]), `${t} keeps a gap from ${id}`);
});

test('a sub-cluster’s cells grow away from the centre', () => {
  const layout = layoutCell({ kids: kidsOf(hubFixture()), rootId: 'root', style: 'hub' });
  const pos = layout.positions;
  const span = (a, b) => Math.max(Math.abs(a.q - b.q), Math.abs(a.r - b.r), Math.abs(a.q + a.r - b.q - b.r));
  for (let i = 0; i < 5; i += 1) {
    for (const id of layout.order.filter((x) => layout.parentHead[x] === `Y${i}` && x !== `Y${i}`)) {
      assert.ok(span(pos[id], pos.X) > span(pos[`Y${i}`], pos.X), `${id} is further from the centre than its head`);
    }
  }
});

test('compact is the default and unknown values fall back to it', () => {
  const kids = kidsOf(hubFixture());
  const plain = layoutCell({ kids, rootId: 'root' }).positions;
  assert.deepEqual(layoutCell({ kids, rootId: 'root', style: 'compact' }).positions, plain);
  assert.deepEqual(layoutCell({ kids, rootId: 'root', style: 'sideways' }).positions, plain);
  assert.notDeepEqual(layoutCell({ kids, rootId: 'root', style: 'hub' }).positions, plain);
});

test('the layout base changes only for hub and spokes', () => {
  const beads = Object.fromEntries(hubFixture().concat({ id: 'root', parentId: null, kind: 'goal' }).map((b) => [b.id, { createdAt: '2026-01-01', ...b }]));
  const base = (style) => layoutBase({ beads, rootId: 'root', saved: {}, style });
  assert.equal(base(undefined), base('compact'));
  assert.equal(base(null), base('compact'));
  assert.notEqual(base('hub'), base('compact'));
});

for (const style of ['compact', 'hub']) {
  test(`${style}: cells placed by hand never move when new work arrives`, () => {
    const saved = {
      X: { q: 0, r: 0 }, Y0: { q: 1, r: 0 }, 'Y0-0': { q: 2, r: 0 }, 'Y0-1': { q: 3, r: -1 },
      Y1: { q: -1, r: 0 }, 'Y1-0': { q: -2, r: 0 }, T: { q: 12, r: 0 }, 'T-0': { q: 13, r: 0 },
    };
    const layout = layoutCell({ kids: kidsOf(hubFixture()), rootId: 'root', saved, style });
    for (const [id, p] of Object.entries(saved)) assert.deepEqual(layout.positions[id], p, `${id} stays where it was placed`);
    assert.equal(new Set(Object.values(layout.positions).map(at)).size, Object.keys(layout.positions).length);
  });
}

test('hub: new cells join a pinned map without moving anything and without touching other groups', () => {
  const beads = hubFixture([3, 4, 2]);
  const saved = layoutCell({ kids: kidsOf(beads), rootId: 'root', style: 'hub' }).positions;
  const more = [...beads, { id: 'Y1-new', parentId: 'Y1', createdAt: '2026-03-01' }, cluster('Y9', 'X', '2026-03-02'), ...cells('Y9', 2)];
  const layout = layoutCell({ kids: kidsOf(more), rootId: 'root', saved, style: 'hub' });
  for (const [id, p] of Object.entries(saved)) assert.deepEqual(layout.positions[id], p, `${id} did not move`);
  assert.ok(['Y1-new', 'Y9', 'Y9-0', 'Y9-1'].every((id) => layout.positions[id]));
  const touches = contacts(layout);
  assert.ok(touches.every((pair) => pair.includes('Y9')), 'only the new sub-cluster’s head may touch another group');
  assert.ok(touches.length <= 1, 'it touches as few other cells as it can');
  assert.equal(layout.attachments.Y9.status, 'direct');
});

for (const sizes of [[2, 2, 4, 2], [2, 2, 2], [3, 3, 3]]) {
  test(`hub: spokes of ${sizes.join(', ')} cells grow wide and round, not in lines, with a gap between them`, () => {
    const layout = layoutCell({ kids: kidsOf(hubFixture(sizes)), rootId: 'root', style: 'hub' });
    assertHub(layout);
    for (const spoke of spokes(layout, 'X')) {
      const [head] = spoke;
      if (spoke.length === 3) assert.ok(spoke.every((a) => spoke.every((b) => a === b || touching(a, b))), `a three-cell spoke is a triangle: ${JSON.stringify(spoke)}`);
      if (spoke.length >= 3) assert.ok(!inLine(spoke), `spoke ${JSON.stringify(spoke)} is not a straight line`);
      assert.ok(spoke.every((p) => apart(p, head) <= (spoke.length <= 3 ? 1 : 2)), `spoke ${JSON.stringify(spoke)} stays close to its head`);
    }
  });
}

test('hub: when neighbouring heads block a triangle, a small spoke bends rather than running straight where it can', () => {
  const layout = layoutCell({ kids: kidsOf(hubFixture([3, 4, 2, 3, 2])), rootId: 'root', style: 'hub' });
  assertHub(layout);
  const straight = spokes(layout, 'X').filter((spoke) => spoke.length >= 3 && inLine(spoke));
  assert.ok(straight.length <= 1, `straight spokes: ${JSON.stringify(straight)}`);
});

test('hub: a crowded hub still places new work, attached, without moving anything', () => {
  const beads = hubFixture([3, 4, 2, 5, 3, 4]);
  const saved = layoutCell({ kids: kidsOf(beads), rootId: 'root', style: 'hub' }).positions;
  const more = [...beads, cluster('Y9', 'X', '2026-03-02'), ...cells('Y9', 3)];
  const layout = layoutCell({ kids: kidsOf(more), rootId: 'root', saved, style: 'hub' });
  for (const [id, p] of Object.entries(saved)) assert.deepEqual(layout.positions[id], p, `${id} did not move`);
  assert.equal(new Set(Object.values(layout.positions).map(at)).size, Object.keys(layout.positions).length);
  assert.notEqual(layout.attachments.Y9.status, 'detached');
});

function settingFixture() {
  const f = pickupFixture();
  const raw = (id, parentId, kind = 'work') => ({ id, title: id, status: 'open', updated_at: 'r1', metadata: { hive_kind: kind }, ...(kind === 'workstream' ? { issue_type: 'epic' } : {}), dependencies: [{ issue_id: id, depends_on_id: parentId, type: 'parent-child' }] });
  for (let i = 0; i < 3; i += 1) {
    f.live[`s${i}`] = raw(`s${i}`, 'ws', 'workstream');
    for (let j = 0; j < 3; j += 1) f.live[`s${i}-${j}`] = raw(`s${i}-${j}`, `s${i}`);
  }
  f.rt.metadata.mutate((d) => Object.assign(d, { beadLayout: { cell: { a: { q: 7, r: 7 } } }, arrangeAspect: {}, archived: {} }));
  return f;
}

test('changing the setting keeps every cell where it is drawn now', async () => {
  const f = settingFixture();
  await f.rt.snapshots.refresh();
  const beads = f.rt.snapshots.graph.beads;
  const drawn = (doc) => drawnNow({ beads, rootId: 'root', saved: doc.beadLayout.cell || {}, aspect: null, style: doc.cells.cell.layoutStyle, archived: {} });
  const before = drawn(f.doc());
  const out = setLayoutStyle(f.rt, { cellId: 'cell', value: 'hub' });
  assert.equal(out.value, 'hub');
  assert.ok(out.pinned > 0);
  assert.equal(f.doc().cells.cell.layoutStyle, 'hub');
  assert.deepEqual(f.doc().beadLayout.cell.a, { q: 7, r: 7 });
  assert.deepEqual(drawn(f.doc()), before);
  assert.equal(f.doc().beadLayout.cell.root, undefined);
  const back = drawn(f.doc());
  setLayoutStyle(f.rt, { cellId: 'cell', value: 'compact' });
  assert.deepEqual(drawn(f.doc()), back);
});

test('the setting refuses unknown styles, snapshots and retired hives, and is a no-op when unchanged', async () => {
  const f = settingFixture();
  await f.rt.snapshots.refresh();
  assert.throws(() => setLayoutStyle(f.rt, { cellId: 'cell', value: 'grid' }), /Compact or Hub and spokes/);
  const unchanged = structuredClone(f.doc().beadLayout);
  assert.deepEqual(setLayoutStyle(f.rt, { cellId: 'cell', value: 'compact' }), { cellId: 'cell', value: 'compact', pinned: 0 });
  assert.deepEqual(f.doc().beadLayout, unchanged);
  f.rt.snapshots.hierarchyCurrent = false;
  assert.throws(() => setLayoutStyle(f.rt, { cellId: 'cell', value: 'hub' }));
  assert.deepEqual(f.doc().beadLayout, unchanged);
  assert.equal(f.doc().cells.cell.layoutStyle, undefined);
  f.rt.snapshots.hierarchyCurrent = true;
  f.rt.metadata.mutate((d) => { d.cells.cell.retired = { outcome: 'done' }; });
  assert.throws(() => setLayoutStyle(f.rt, { cellId: 'cell', value: 'hub' }), /retired/);
  f.rt.metadata.mutate((d) => { delete d.cells.cell.retired; d.cells.cell.snapshot = true; });
  assert.throws(() => setLayoutStyle(f.rt, { cellId: 'cell', value: 'hub' }), (err) => err.code === 'snapshot');
});

function reorgFixture(style) {
  const f = pickupFixture();
  const raw = (id, parentId) => ({ id, title: id, status: 'open', updated_at: 'r1', metadata: { hive_kind: 'work' }, dependencies: [{ issue_id: id, depends_on_id: parentId, type: 'parent-child' }] });
  for (let i = 1; i <= 8; i += 1) f.live[`c${i}`] = raw(`c${i}`, 'ws');
  f.live.other = { ...raw('other', 'root'), issue_type: 'epic', metadata: { hive_kind: 'workstream' } };
  f.live.o1 = raw('o1', 'other');
  fakeRestructure(f);
  f.rt.metadata.mutate((d) => {
    d.cells.cell.layoutStyle = style;
    Object.assign(d, { beadLayout: { cell: { ws: { q: 0, r: 0 }, other: { q: 10, r: 0 }, o1: { q: 11, r: 0 } } }, arrangeAspect: {}, archived: {}, threads: {} });
  });
  return f;
}

const plan = {
  summary: 'By layer',
  clusters: [
    { title: 'Interface', rationale: 'What people see', cells: ['a', 'c1', 'c2', 'c3', 'c4'] },
    { title: 'Storage', rationale: 'Where data lives', cells: ['b', 'c5', 'c6', 'c7', 'c8'] },
  ],
  ungrouped: [],
};

for (const style of ['hub', 'compact']) {
  test(`${style}: Apply puts the re-laid cells exactly where the A/B preview drew them, and nothing outside the cluster moves`, async () => {
    const f = reorgFixture(style);
    await f.rt.snapshots.refresh();
    const beads = f.rt.snapshots.graph.beads;
    const scope = reorgScope(beads, 'ws');
    const checked = validatePlan(scope, plan);
    assert.ok(checked.ok, checked.errors.join(' '));
    const shown = previewBeads(beads, scope, checked.plan);
    const placing = placedByPreview(shown.beads, shown.changes, 'ws');
    const saved = Object.fromEntries(Object.entries(f.doc().beadLayout.cell).filter(([id]) => !placing.has(id)));
    const preview = layoutCell({ kids: activeKids(shown.beads), rootId: 'root', saved, style }).positions;
    if (style === 'hub') assertHub(layoutCell({ kids: activeKids(shown.beads), rootId: 'root', saved, style }));

    const out = await applyReorganisation(f.rt, f.host, { cell: f.doc().cells.cell, headId: 'ws', plan: checked.plan, base: baseOf(scope), label: 'A' });
    assert.equal(out.applied, true);
    const after = f.rt.snapshots.graph.beads;
    const real = (id) => (isGhost(id) ? out.created[id.slice(ghostId('').length)] : id);
    const final = layoutCell({ kids: activeKids(after), rootId: 'root', saved: f.doc().beadLayout.cell, style }).positions;
    for (const id of placing) assert.deepEqual(final[real(id)], preview[id], `${real(id)} is where the preview showed it`);
    for (const id of placing) assert.deepEqual(f.doc().beadLayout.cell[real(id)], preview[id], `${real(id)} is saved at its previewed hex`);
    for (const id of ['ws', 'other', 'o1']) assert.deepEqual(final[id], f.doc().beadLayout.cell[id]);
    assert.deepEqual(f.doc().beadLayout.cell.other, { q: 10, r: 0 });
  });
}

for (const style of ['hub', 'compact']) {
  test(`${style}: a saved cell that Reorganise moves to another cluster is re-placed beside it, as the preview shows`, async () => {
    const f = reorgFixture(style);
    f.rt.metadata.mutate((d) => { d.beadLayout.cell.a = { q: 30, r: 30 }; });
    await f.rt.snapshots.refresh();
    const beads = f.rt.snapshots.graph.beads;
    const scope = reorgScope(beads, 'ws');
    const checked = validatePlan(scope, plan);
    const shown = previewBeads(beads, scope, checked.plan);
    const placing = placedByPreview(shown.beads, shown.changes, 'ws');
    assert.ok(placing.has('a'));
    const saved = Object.fromEntries(Object.entries(f.doc().beadLayout.cell).filter(([id]) => !placing.has(id)));
    const preview = layoutCell({ kids: activeKids(shown.beads), rootId: 'root', saved, style }).positions;
    assert.notDeepEqual(preview.a, { q: 30, r: 30 });

    const out = await applyReorganisation(f.rt, f.host, { cell: f.doc().cells.cell, headId: 'ws', plan: checked.plan, base: baseOf(scope), label: 'A' });
    assert.equal(out.applied, true);
    const head = out.created[[...placing].find((id) => isGhost(id) && shown.beads[id]?.title === 'Interface').slice(ghostId('').length)];
    const final = layoutCell({ kids: activeKids(f.rt.snapshots.graph.beads), rootId: 'root', saved: f.doc().beadLayout.cell, style });
    assert.deepEqual(f.doc().beadLayout.cell.a, preview.a);
    assert.equal(final.parentHead.a, head);
    for (const id of ['ws', 'other', 'o1']) assert.deepEqual(final.positions[id], f.doc().beadLayout.cell[id]);
  });
}

test('hub: six sub-clusters, the most a Reorganise can make, all sit round the hub apart from each other', () => {
  const layout = layoutCell({ kids: kidsOf(hubFixture([4, 3, 5, 2, 4, 3])), rootId: 'root', style: 'hub' });
  for (let i = 0; i < 6; i += 1) assert.ok(touching(layout.positions[`Y${i}`], layout.positions.X), `Y${i} sits next to X`);
  assertHub(layout);
});

function hideDoneFixture() {
  const f = settingFixture();
  const raw = (id, parentId, status = 'open') => ({ id, title: id, status, updated_at: 'r1', metadata: { hive_kind: 'work' }, dependencies: [{ issue_id: id, depends_on_id: parentId, type: 'parent-child' }] });
  for (let i = 0; i < 3; i += 1) f.live[`s0-done${i}`] = raw(`s0-done${i}`, 's0', 'closed');
  for (let i = 3; i < 6; i += 1) f.live[`s0-${i}`] = raw(`s0-${i}`, 's0');
  return f;
}

async function mapView(f, hideDone) {
  await f.rt.snapshots.refresh();
  const beads = f.rt.snapshots.graph.beads;
  const d = f.doc();
  const saved = d.beadLayout.cell || {};
  const closed = new Set(Object.values(beads).filter((b) => b.status === 'closed').map((b) => b.id));
  const hidden = hideDone ? closed : new Set();
  const style = d.cells.cell.layoutStyle;
  const layout = layoutCell({ kids: activeKids(beads), rootId: 'root', saved, style, yieldIds: closed, hidden });
  const base = layoutBase({ beads, rootId: 'root', saved, aspect: null, style, hidden: [] });
  const visible = Object.fromEntries(layout.order.filter((id) => !hidden.has(id)).map((id) => [id, layout.positions[id]]));
  const unsaved = Object.fromEntries(Object.entries(visible).filter(([id]) => !saved[id]));
  return { visible, unsaved, base };
}

test('with Hide done on, switching layout keeps every visible cell where the map drew it', async () => {
  const f = hideDoneFixture();
  const before = await mapView(f, true);
  const full = await mapView(f, false);
  assert.notDeepEqual(before.unsaved, Object.fromEntries(Object.keys(before.unsaved).map((id) => [id, full.visible[id]])), 'the fixture draws differently with Hide done on');
  setLayoutStyle(f.rt, { cellId: 'cell', value: 'hub', positions: before.unsaved, base: before.base });
  assert.deepEqual((await mapView(f, true)).visible, before.visible);
});

test('a layout switch drawn on an out-of-date map is refused and changes nothing', async () => {
  const f = hideDoneFixture();
  const before = await mapView(f, true);
  const doc = structuredClone(f.doc());
  assert.throws(() => setLayoutStyle(f.rt, { cellId: 'cell', value: 'hub', positions: before.unsaved, base: 'old' }), (err) => err.code === 'stale');
  assert.deepEqual(f.doc().beadLayout, doc.beadLayout);
  assert.equal(f.doc().cells.cell.layoutStyle, undefined);
});

// What the map draws for an A/B preview, as the map works it out.
function previewMap(beads, saved, placing, hideDone, style) {
  const kids = activeKids(beads);
  const closed = new Set(Object.values(beads).filter((b) => b.status === 'closed').map((b) => b.id));
  const kept = Object.fromEntries(Object.entries(saved).filter(([id]) => !placing.has(id)));
  const shown = { ...kept, ...reorganisedPlaces({ beads, rootId: 'root', saved: kept, style, archived: {}, ids: placing }) };
  return mapLayout(beads, shown, hideDone, style, kids, closed);
}

function mapLayout(beads, saved, hideDone, style, kids = activeKids(beads), closed = new Set(Object.values(beads).filter((b) => b.status === 'closed').map((b) => b.id))) {
  const full = layoutCell({ kids, rootId: 'root', saved, style, yieldIds: closed });
  const hidden = hideDone ? hiddenWork({ beads }, full, kids, ['root', ...full.groupHeads]).hidden : new Set();
  const layout = hidden.size ? layoutCell({ kids, rootId: 'root', saved, style, yieldIds: closed, hidden }) : full;
  return { layout, visible: layout.order.filter((id) => !hidden.has(id)) };
}

test('hub: with Hide done on, the A/B preview draws moved cells where Apply saves them', async () => {
  const f = reorgFixture('hub');
  const raw = (id, parentId, status) => ({ id, title: id, status, updated_at: 'r1', metadata: { hive_kind: 'work' }, dependencies: [{ issue_id: id, depends_on_id: parentId, type: 'parent-child' }] });
  f.live.gone = raw('gone', 'ws', 'closed');
  await f.rt.snapshots.refresh();
  const beads = f.rt.snapshots.graph.beads;
  const scope = reorgScope(beads, 'ws');
  const checked = validatePlan(scope, plan);
  assert.ok(checked.ok, checked.errors.join(' '));
  const shown = previewBeads(beads, scope, checked.plan);
  const placing = placedByPreview(shown.beads, shown.changes, 'ws');
  const drawn = previewMap(shown.beads, f.doc().beadLayout.cell, placing, true, 'hub').layout.positions;
  const out = await applyReorganisation(f.rt, f.host, { cell: f.doc().cells.cell, headId: 'ws', plan: checked.plan, base: baseOf(scope), label: 'A' });
  const real = (id) => (isGhost(id) ? out.created[id.slice(ghostId('').length)] : id);
  for (const id of placing) assert.deepEqual(f.doc().beadLayout.cell[real(id)], drawn[id], `${real(id)} is saved where the preview drew it`);
});

// A cluster whose sub-clusters hold more done work than fits round their
// saved hexes, so with done work shown the map draws the whole cluster
// somewhere else. Reorganise moves s0-b from s0 to s1.
function crowdedFixture() {
  const f = pickupFixture();
  const raw = (id, parentId, { status = 'open', kind = 'work', created = '2026-01-01' } = {}) => ({ id, title: id, status, created_at: created, updated_at: 'r1', metadata: { hive_kind: kind }, ...(kind === 'workstream' ? { issue_type: 'epic' } : {}), dependencies: [{ issue_id: id, depends_on_id: parentId, type: 'parent-child' }] });
  const saved = { ws: { q: 0, r: 0 }, a: { q: -1, r: 0 }, b: { q: -1, r: 1 }, s0: { q: 1, r: 0 }, 's0-a': { q: 2, r: 0 }, 's0-b': { q: 2, r: -1 }, s1: { q: 0, r: 1 }, 's1-a': { q: 0, r: 2 }, 's1-b': { q: 1, r: 1 } };
  for (const s of ['s0', 's1']) {
    f.live[s] = raw(s, 'ws', { kind: 'workstream' });
    f.live[`${s}-a`] = raw(`${s}-a`, s);
    f.live[`${s}-b`] = raw(`${s}-b`, s, { created: '2026-06-01' });
    for (let i = 0; i < 12; i += 1) f.live[`${s}-done${i}`] = raw(`${s}-done${i}`, s, { status: 'closed' });
  }
  let n = 0;
  for (let q = -3; q <= 3; q += 1) for (let r = -3; r <= 3; r += 1) {
    if (Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r)) !== 3) continue;
    const id = `fence${n++}`;
    f.live[id] = raw(id, 'root', { kind: 'workstream' });
    saved[id] = { q, r };
  }
  fakeRestructure(f);
  f.rt.metadata.mutate((d) => Object.assign(d, { beadLayout: { cell: saved }, arrangeAspect: {}, archived: {}, threads: {} }));
  return f;
}

const crowdedPlan = {
  summary: 'Move one cell',
  clusters: [
    { id: 's0', title: 's0', rationale: 'First part.', cells: ['s0-a', 'a'] },
    { id: 's1', title: 's1', rationale: 'Second part.', cells: ['s1-a', 's1-b', 's0-b'] },
  ],
  ungrouped: ['b'],
};

const beside = ({ layout, visible }, id) => visible.some((other) => other !== id
  && (layout.parentHead[other] === layout.parentHead[id] || other === layout.parentHead[id])
  && touching(layout.positions[other], layout.positions[id]));

test('a cell Reorganise moves is drawn and saved beside its new cluster when done work pushes the cluster off its saved hexes', async () => {
  const style = 'compact';
  const f = crowdedFixture();
  await f.rt.snapshots.refresh();
  const beads = f.rt.snapshots.graph.beads;
  const saved = f.doc().beadLayout.cell;
  assert.notDeepEqual(mapLayout(beads, saved, false, style).layout.positions.ws, saved.ws, 'with done work shown, the cluster is drawn away from its saved hexes');
  const scope = reorgScope(beads, 'ws');
  const checked = validatePlan(scope, crowdedPlan);
  assert.ok(checked.ok, checked.errors.join(' '));
  const shown = previewBeads(beads, scope, checked.plan);
  const placing = placedByPreview(shown.beads, shown.changes, 'ws');
  assert.ok(placing.has('s0-b'));
  const previews = {};
  for (const hideDone of [true, false]) {
    const view = previewMap(shown.beads, saved, placing, hideDone, style);
    for (const id of placing) assert.ok(beside(view, id), `Hide done ${hideDone ? 'on' : 'off'}: ${id} is drawn beside its new cluster, at ${at(view.layout.positions[id])}`);
    previews[hideDone] = view.layout.positions;
  }

  const out = await applyReorganisation(f.rt, f.host, { cell: f.doc().cells.cell, headId: 'ws', plan: checked.plan, base: baseOf(scope), label: 'A' });
  assert.equal(out.applied, true);
  const after = f.rt.snapshots.graph.beads;
  for (const id of placing) assert.deepEqual(f.doc().beadLayout.cell[id], previews.true[id], `${id} is saved where the Hide done preview drew it`);
  for (const hideDone of [true, false]) {
    const view = mapLayout(after, f.doc().beadLayout.cell, hideDone, style);
    for (const id of placing) {
      assert.deepEqual(view.layout.positions[id], previews[hideDone][id], `Hide done ${hideDone ? 'on' : 'off'}: ${id} stays where the preview drew it`);
      assert.ok(beside(view, id), `Hide done ${hideDone ? 'on' : 'off'}: ${id} sits beside its new cluster after Apply`);
    }
  }
  assert.deepEqual(f.doc().beadLayout.cell.ws, saved.ws, 'the reorganised cluster keeps its saved hex');
  for (const id of Object.keys(saved).filter((id) => id.startsWith('fence'))) assert.deepEqual(f.doc().beadLayout.cell[id], saved[id], `${id}, outside the cluster, keeps its saved hex`);
});

test('hub: a Reorganise into six sub-clusters keeps groups apart in the preview', async () => {
  const f = reorgFixture('hub');
  const raw = (id, parentId) => ({ id, title: id, status: 'open', updated_at: 'r1', metadata: { hive_kind: 'work' }, dependencies: [{ issue_id: id, depends_on_id: parentId, type: 'parent-child' }] });
  for (let i = 9; i <= 14; i += 1) f.live[`c${i}`] = raw(`c${i}`, 'ws');
  await f.rt.snapshots.refresh();
  const beads = f.rt.snapshots.graph.beads;
  const scope = reorgScope(beads, 'ws');
  const ids = scope.cells.map((c) => c.id);
  const six = { summary: 'Six', ungrouped: [], clusters: Array.from({ length: 6 }, (_, i) => ({ title: `Group ${i}`, rationale: 'Related work.', cells: ids.filter((_, j) => j % 6 === i) })) };
  const checked = validatePlan(scope, six);
  assert.ok(checked.ok, checked.errors.join(' '));
  const shown = previewBeads(beads, scope, checked.plan);
  const placing = placedByPreview(shown.beads, shown.changes, 'ws');
  const saved = Object.fromEntries(Object.entries(f.doc().beadLayout.cell).filter(([id]) => !placing.has(id)));
  const layout = layoutCell({ kids: activeKids(shown.beads), rootId: 'root', saved, style: 'hub' });
  assertHub(layout);
  for (const id of Object.keys(shown.beads).filter(isGhost)) assert.ok(touching(layout.positions[id], layout.positions.ws), `${id} sits next to the reorganised cluster`);
});

for (const style of ['compact', 'hub']) {
  test(`${style}: Reorganise re-lays all the cluster’s open work, even cells it leaves where they are, and nothing outside it`, async () => {
    const f = reorgFixture(style);
    f.rt.metadata.mutate((d) => { d.beadLayout.cell.c5 = { q: 20, r: -9 }; });
    await f.rt.snapshots.refresh();
    const beads = f.rt.snapshots.graph.beads;
    const scope = reorgScope(beads, 'ws');
    const stays = { ...plan, clusters: [plan.clusters[0], { ...plan.clusters[1], cells: ['b', 'c6', 'c7', 'c8'] }], ungrouped: ['c5'] };
    const checked = validatePlan(scope, stays);
    assert.ok(checked.ok, checked.errors.join(' '));
    const shown = previewBeads(beads, scope, checked.plan);
    assert.ok(!shown.changes.reparents.some((r) => r.id === 'c5'), 'c5 stays directly in the cluster');
    const placing = placedByPreview(shown.beads, shown.changes, 'ws');
    assert.ok(placing.has('c5') && !placing.has('ws') && !placing.has('other') && !placing.has('o1'));
    const drawn = previewMap(shown.beads, f.doc().beadLayout.cell, placing, true, style);
    assert.ok(beside(drawn, 'c5'), `c5 is drawn beside its cluster, at ${at(drawn.layout.positions.c5)}`);

    const out = await applyReorganisation(f.rt, f.host, { cell: f.doc().cells.cell, headId: 'ws', plan: checked.plan, base: baseOf(scope), label: 'A' });
    assert.equal(out.applied, true);
    assert.deepEqual(f.doc().beadLayout.cell.c5, drawn.layout.positions.c5);
    for (const [id, p] of Object.entries({ ws: { q: 0, r: 0 }, other: { q: 10, r: 0 }, o1: { q: 11, r: 0 } })) assert.deepEqual(f.doc().beadLayout.cell[id], p, `${id} keeps its saved hex`);
  });
}

test('a proposal that changes nothing re-lays nothing', async () => {
  const f = reorgFixture('compact');
  await f.rt.snapshots.refresh();
  const beads = f.rt.snapshots.graph.beads;
  const scope = reorgScope(beads, 'ws');
  const checked = validatePlan(scope, { summary: 'As it is', clusters: [], ungrouped: scope.cells.map((c) => c.id) });
  assert.ok(checked.ok, checked.errors.join(' '));
  const shown = previewBeads(beads, scope, checked.plan);
  assert.equal(placedByPreview(shown.beads, shown.changes, 'ws').size, 0);
});

const ring = (a, b) => (Math.abs(a.q - b.q) + Math.abs(a.r - b.r) + Math.abs(a.q - b.q + a.r - b.r)) / 2;

// The mean ring of `n` hexes packed ring by ring around a centre.
function packedMean(n) {
  let sum = 0, left = n;
  for (let k = 0; left > 0; k += 1) { const c = Math.min(left, k ? 6 * k : 1); sum += c * k; left -= c; }
  return sum / n;
}

for (const [sizes, loose] of [[[3, 4, 2, 5, 3], 3], [[3, 4, 2, 5, 3], 0], [[4, 3, 5, 2, 4, 3], 3], [[3, 4, 2], 0], [[2, 2, 2], 0], [[5, 5], 0]]) {
  test(`compact: a cluster with sub-clusters of ${sizes.join('/')} and ${loose} loose cells packs tightly around its head`, () => {
    const beads = hubFixture(sizes).concat(cells('X', loose));
    const layout = layoutCell({ kids: kidsOf(beads), rootId: 'root', style: 'compact' });
    const p = layout.positions;
    const family = layout.order.filter((id) => id === 'X' || layout.parentHead[id] === 'X' || layout.regionParents[layout.parentHead[id]] === 'X');
    const mean = family.reduce((n, id) => n + ring(p[id], p.X), 0) / family.length;
    assert.ok(mean <= packedMean(family.length) + 0.15, `mean ring ${mean.toFixed(2)} against ${packedMean(family.length).toFixed(2)} packed`);
    for (const head of layout.groupHeads.filter((id) => layout.regionParents[id] === 'X')) {
      const members = layout.order.filter((id) => layout.parentHead[id] === head && id !== head);
      for (const id of members) assert.equal(ring(p[id], p[head]), 1, `${id} sits beside its head`);
      assert.equal(pieces([head, ...members].map((id) => p[id])), 1, `${head} is one piece`);
    }
    for (const [head, state] of Object.entries(layout.attachments)) assert.notEqual(state.status, 'detached', `${head} stays attached`);
  });
}

test('switching Hide done on keeps saved hexes even where done work shown draws the cluster elsewhere', async () => {
  const f = crowdedFixture();
  await f.rt.snapshots.refresh();
  const beads = f.rt.snapshots.graph.beads;
  const saved = f.doc().beadLayout.cell;
  const kids = activeKids(beads);
  const closed = new Set(Object.values(beads).filter((b) => b.status === 'closed').map((b) => b.id));
  const full = layoutCell({ kids, rootId: 'root', saved, yieldIds: closed });
  assert.notDeepEqual(full.positions.ws, saved.ws, 'with done work shown, the cluster is drawn away from its saved hexes');
  const { hidden } = hiddenWork({ beads }, full, kids, ['root', ...full.groupHeads]);
  assert.ok(planHide({ layout: full, kids, saved, hidden }).positions.ws, 'the general plan would save the shifted hex');
  const plan = planHide({ layout: full, kids, saved, hidden, keepSaved: true });
  assert.equal(plan.ok, true);
  for (const id of Object.keys(saved)) assert.equal(plan.positions[id], undefined, `${id} keeps its saved hex`);
  const after = layoutCell({ kids, rootId: 'root', saved: { ...saved, ...plan.positions }, yieldIds: closed, hidden });
  for (const id of ['ws', 's0', 's1', 's0-a', 's0-b', 's1-a', 's1-b', 'a', 'b']) assert.deepEqual(after.positions[id], saved[id], `${id} is drawn at its saved hex with Hide done on`);
});
