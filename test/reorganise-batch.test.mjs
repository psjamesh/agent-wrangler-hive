import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { hardenedAdapter, behave } from './helpers/beads-fake.mjs';

test('a restructure checks the store and writes one quoted batch in the same job', async (t) => {
  let lines = null;
  const f = await hardenedAdapter(t, {
    script: (args) => {
      if (args[0] === 'batch') lines = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8');
      return behave.ok(args[0] === 'export' ? '' : '{"status":"ok"}');
    },
  });
  const before = f.adapter.hierarchy.generation;
  const seen = [];
  await f.adapter.restructure([
    { op: 'move', id: 'c-1', from: 'p-1', to: 'p-2' },
    { op: 'rename', id: 'p-2', title: 'Say "hi" \\ there' },
    { op: 'close', id: 'p-1', reason: 'superseded: Reorganised' },
  ], 'aw:human', 'op_1', (ctx) => seen.push(ctx));
  assert.equal(seen.length, 1);
  assert.deepEqual(f.spawned.map((s) => s.args[0]), ['export', 'batch']);
  assert.equal(lines, 'dep remove c-1 p-1\ndep add c-1 p-2 parent-child\nupdate p-2 title="Say \\"hi\\" \\\\ there"\nclose p-1 "superseded: Reorganised"\n');
  assert.equal(f.adapter.hierarchy.generation, before + 2);
});

test('a restructure refuses line breaks and writes nothing when its check fails', async (t) => {
  const f = await hardenedAdapter(t, { script: () => behave.ok('') });
  await assert.rejects(f.adapter.restructure([{ op: 'rename', id: 'p-1', title: 'two\nclose p-2' }], 'aw:human', 'op_2', () => {}), /one line/);
  assert.deepEqual(f.spawned, []);
  await assert.rejects(f.adapter.restructure([{ op: 'close', id: 'p-1', reason: 'x' }], 'aw:human', 'op_3', () => { throw new Error('stale'); }), /stale/);
  assert.deepEqual(f.spawned.map((s) => s.args[0]), ['export']);
});
