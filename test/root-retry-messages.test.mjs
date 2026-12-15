import test from 'node:test';
import assert from 'node:assert/strict';
import { retryCellRoot } from '../server/ops.js';

const rtWith = (cell) => ({ metadata: { cell: () => cell } });

test('retrying a hive description names it as the description in its refusals', () => {
  assert.throws(() => retryCellRoot(rtWith({ taskId: 't', rootBeadId: 'root' }), {}, { cellId: 'c' }), { message: 'This hive already has a description.' });
  for (const state of ['pending', 'uncertain']) {
    assert.throws(() => retryCellRoot(rtWith({ taskId: 't', setup: { state } }), {}, { cellId: 'c' }), { message: 'The last attempt to create this hive\'s description has an unknown outcome. Reconcile it first.' });
  }
});
