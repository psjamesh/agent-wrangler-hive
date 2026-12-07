import test from 'node:test';
import assert from 'node:assert/strict';
import { titleSimilarity, duplicateTopics, newTopicArg } from '../server/destinations.js';

test('title similarity matches paraphrases and ignores weak overlaps', () => {
  assert.ok(titleSimilarity('Duplicate topics keep appearing in the hive', 'Duplicate topic keeps appearing in hive') >= 0.65);
  assert.ok(titleSimilarity('Still seeing threads being spawned for similar discussions…', 'Threads being spawned for similar discussions') >= 0.65);
  assert.equal(titleSimilarity('Merge approval for PR', 'Merge approval for PR'), 1);
  assert.equal(titleSimilarity('Near-duplicate topic detection', 'Near duplicate topic detection'), 1);
  assert.equal(titleSimilarity('Fix duplicate-topic detection', 'Fix duplicate topic detection'), 1);
  assert.equal(titleSimilarity('Keep-awake setting for AC power', 'Keep awake setting for AC power'), 1);
  assert.equal(titleSimilarity('Keychain', 'keychain'), 1);
  assert.ok(titleSimilarity('Merge approval for the keychain fix', 'Merge approval for the toast fix') < 0.65);
  assert.equal(titleSimilarity('Keychain fix', 'Toast fix'), 0);
  assert.equal(titleSimilarity('the of and', 'the of and'), 0);
});

test('duplicate topics are limited to visible open topics near the cell', () => {
  const beads = {
    root: { id: 'root', status: 'open' },
    ws: { id: 'ws', parentId: 'root', kind: 'workstream', status: 'open' },
    a: { id: 'a', parentId: 'ws', status: 'open' },
    b: { id: 'b', parentId: 'ws', status: 'open' },
    ws2: { id: 'ws2', parentId: 'root', kind: 'workstream', status: 'open' },
    c: { id: 'c', parentId: 'ws2', status: 'open' },
    done: { id: 'done', parentId: 'ws', status: 'closed' },
  };
  const title = 'Release notes for labels';
  const topic = (id, beadId, extra = {}) => ({ id, title, beadId, ...extra });
  const threads = { cell: Object.fromEntries([
    topic('thr_000000000001', 'b'), topic('thr_000000000002', 'root'), topic('thr_000000000003', null),
    topic('thr_000000000004', 'c'), topic('thr_000000000005', 'done'), topic('thr_000000000006', 'a', { origin: 'schedule' }),
  ].map(t => [t.id, t])) };
  const ids = duplicateTopics({ threads }, 'cell', 'Labels release notes', { beads, beadIds: ['a'] }).map(m => m.thread_id).sort();
  assert.deepEqual(ids, ['thr_000000000001', 'thr_000000000002', 'thr_000000000003']);
});

test('new_topic.distinct_from accepts one id or a list', () => {
  assert.deepEqual(newTopicArg({ title: 'T', reason: 'R', distinct_from: 'thr_0123456789ab' }).distinctFrom, ['thr_0123456789ab']);
  assert.deepEqual(newTopicArg({ title: 'T', reason: 'R', distinct_from: ['thr_0123456789ab', 'thr_0123456789ab'] }).distinctFrom, ['thr_0123456789ab']);
  assert.equal(newTopicArg({ title: 'T', reason: 'R' }).distinctFrom, undefined);
  for (const bad of [[], 'thr_x', [42], {}]) assert.throws(() => newTopicArg({ title: 'T', reason: 'R', distinct_from: bad }), /distinct_from/);
});
