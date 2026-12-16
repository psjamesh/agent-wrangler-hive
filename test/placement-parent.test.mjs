import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { activeKids } from '../public/archive-layout.js';
import { layoutCell, groupRegions } from '../public/cell-layout.js';
import { subPattern } from '../public/workstream-colours.js';
import { placedBeads, placedLayout, settlePlacements } from '../public/placements.js';

const graphBeads = () => ({
  root: { id: 'root', kind: 'goal', createdAt: '1' },
  top: { id: 'top', parentId: 'root', kind: 'workstream', createdAt: '2' },
  alpha: { id: 'alpha', parentId: 'top', kind: 'workstream', createdAt: '3' },
  beta: { id: 'beta', parentId: 'top', kind: 'workstream', createdAt: '4' },
  a1: { id: 'a1', parentId: 'alpha', kind: 'task', createdAt: '5' },
  a2: { id: 'a2', parentId: 'alpha', kind: 'task', createdAt: '6' },
  b1: { id: 'b1', parentId: 'beta', kind: 'task', createdAt: '7' },
});

function drawn(beads, placements) {
  const shown = placedBeads('cell', beads, placements);
  const layout = layoutCell({ kids: activeKids(shown), rootId: 'root', saved: placedLayout('cell', {}, placements) });
  const head = layout.patchHeads[layout.halo.a2];
  const region = groupRegions(layout, 60).find((o) => o.headId === head);
  return { head, pattern: subPattern(head, layout.regionParents), region: region.pattern };
}

const move = (until = null, epoch = 'e1') => ({
  kind: 'beads', cellId: 'cell', positions: { a2: { q: 5, r: 5 } }, parents: { a2: { from: 'alpha', to: 'beta' } }, epoch, until,
});

test('the patterns of the two sub-clusters differ', () => {
  const layout = layoutCell({ kids: activeKids(graphBeads()), rootId: 'root' });
  assert.notEqual(subPattern('alpha', layout.regionParents), subPattern('beta', layout.regionParents));
});

test('a cell dropped on another sub-cluster takes its pattern before the graph catches up', () => {
  const beads = graphBeads();
  const want = drawn({ ...beads, a2: { ...beads.a2, parentId: 'beta' } }, []);
  assert.equal(want.head, 'beta');
  assert.deepEqual(drawn(beads, [move()]), want);
});

test('the new parent outlives the saved positions until the graph shows the move', () => {
  const beads = graphBeads();
  const want = drawn({ ...beads, a2: { ...beads.a2, parentId: 'beta' } }, []);
  const settled = settlePlacements([move(4)], { metaEpoch: 'e1', metaVersion: 4, beads });
  assert.equal(settled.length, 1);
  assert.deepEqual(settled[0].positions, {});
  assert.equal(drawn(beads, settled).head, want.head);
  assert.equal(drawn(beads, settled).pattern, want.pattern);
  const elsewhere = settlePlacements([move(4)], { metaEpoch: 'e2', metaVersion: 1, beads });
  assert.equal(drawn(beads, elsewhere).head, 'beta');
});

test('the override ends once the graph shows the cell has left its old parent', () => {
  const beads = graphBeads();
  const moved = { ...beads, a2: { ...beads.a2, parentId: 'beta' } };
  assert.deepEqual(settlePlacements([move(4)], { metaEpoch: 'e1', metaVersion: 4, beads: moved }), []);
  const elsewhere = { ...beads, a2: { ...beads.a2, parentId: 'top' } };
  assert.deepEqual(settlePlacements([move(4)], { metaEpoch: 'e1', metaVersion: 4, beads: elsewhere }), []);
  assert.equal(placedBeads('cell', elsewhere, [move(4)]), elsewhere);
});

test('an unsaved move keeps its positions and other cells keep their placements', () => {
  const beads = graphBeads();
  const plain = { kind: 'beads', cellId: 'cell', positions: { b1: { q: 1, r: 1 } }, epoch: 'e1', until: 4 };
  const pending = move();
  assert.deepEqual(settlePlacements([pending, plain], { metaEpoch: 'e1', metaVersion: 3, beads }), [pending, plain]);
  assert.deepEqual(settlePlacements([plain], { metaEpoch: 'e1', metaVersion: 4, beads }), []);
  assert.equal(placedBeads('other', beads, [pending]), beads);
});

test('a second move before the graph catches up draws the cell in its latest cluster', () => {
  const beads = graphBeads();
  const again = { ...move(), parents: { a2: { from: 'alpha', to: 'top' } }, positions: { a2: { q: 6, r: 6 } } };
  assert.equal(placedBeads('cell', beads, [move(), again]).a2.parentId, 'top');
});

test('a move not yet saved is dropped whole on an epoch change, so a refusal leaves nothing behind', () => {
  const beads = graphBeads();
  const pending = move();
  assert.deepEqual(settlePlacements([pending], { metaEpoch: 'e2', metaVersion: 1, beads }), []);
  assert.equal(drawn(beads, []).head, 'alpha');
});

const clientSource = fs.readFileSync(new URL('../public/client.js', import.meta.url), 'utf8');
const sendCode = clientSource.slice(clientSource.indexOf('function sendPlacement('), clientSource.indexOf('\nfunction busy(', clientSource.indexOf('function sendPlacement(')));
for (const reply of [{ ok: false, error: 'refused' }, { ok: true, metaEpoch: 'new', metaVersion: 2 }]) {
  test(`an epoch change before the reply still lets the move be dropped: ${reply.ok ? 'saved in another epoch' : 'refused'}`, () => {
    const beads = { a: { id: 'a', parentId: 'alpha' } };
    const state = { graph: { hive: { metaEpoch: 'old', metaVersion: 1, beads } }, placements: [] };
    let onReply;
    const sandbox = { state, settleSavedPlacements: settlePlacements, notice() {}, send: (_frame, options) => { onReply = options.onReply; } };
    vm.createContext(sandbox);
    vm.runInContext(sendCode, sandbox);
    sandbox.sendPlacement({}, { kind: 'beads', cellId: 'cell', positions: { a: { q: 1, r: 1 } }, parents: { a: { from: 'alpha', to: 'beta' } } });
    state.graph.hive = { metaEpoch: 'new', metaVersion: 1, beads };
    sandbox.settlePlacements();
    onReply(reply);
    assert.equal(state.placements.length, 0);
    assert.equal(placedBeads('cell', beads, state.placements).a.parentId, 'alpha');
  });
}
