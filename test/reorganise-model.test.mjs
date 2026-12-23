import test from 'node:test';
import assert from 'node:assert/strict';
import { proposalInput, proposalPrompt } from '../server/reorganise-model.js';

const scope = {
  headId: 'ws', title: 'Work', status: 'open',
  clusters: [{ id: 's1', title: 'One', parentId: 'ws', depth: 1 }],
  cells: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'].map((id) => ({ id, title: id, kind: 'work', status: 'open', parentId: 'ws' })),
};
const beads = Object.fromEntries([['ws', 'Work'], ['s1', 'One'], ...scope.cells.map((c) => [c.id, c.id])].map(([id, title]) => [id, { id, title, goal: 'g'.repeat(800), summary: 's'.repeat(800) }]));

test('the model sees the links among the open cells and the cells linked to the same other work', () => {
  const edges = [
    { dependent: 'c1', prerequisite: 'c2', type: 'blocks' },
    { dependent: 'c3', prerequisite: 'done1', type: 'blocks' },
    { dependent: 'c4', prerequisite: 'done1', type: 'related' },
    { dependent: 'x', prerequisite: 'y', type: 'blocks' },
  ];
  const input = proposalInput(beads, scope, edges);
  const cell = (id) => input.open_cells.find((c) => c.id === id);
  assert.deepEqual(cell('c1').linked_cells, [{ cell: 'c2', type: 'blocks' }]);
  assert.deepEqual(cell('c2').linked_cells, [{ cell: 'c1', type: 'blocks' }]);
  assert.deepEqual(cell('c3').shares_links_with, ['c4']);
  assert.deepEqual(cell('c4').shares_links_with, ['c3']);
  assert.equal(cell('c5').linked_cells, undefined);
  assert.equal(cell('c5').shares_links_with, undefined);
  assert.doesNotMatch(JSON.stringify(input), /done1/, 'closed work is not described');
  assert.equal(cell('c1').goal.length, 500);
  assert.equal(cell('c1').summary.length, 500);
});

test('the prompt asks for a minimal change and a fresh regroup under the same nesting and merge rules', () => {
  const prompt = proposalPrompt(scope);
  assert.match(prompt, /A is the minimal change/);
  assert.match(prompt, /B is a fresh regroup/);
  assert.match(prompt, /reuse existing clusters/);
  assert.match(prompt, /unmentioned cell or cluster keeps its current parent/);
  assert.match(prompt, /may come out the same/);
  assert.match(prompt, /all active work moves elsewhere/);
  assert.doesNotMatch(prompt, /must differ/);
});
