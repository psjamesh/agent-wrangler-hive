import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { titleSimilarity, duplicateTopics, newTopicArg } from '../server/destinations.js';

const h = (tag, attrs, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(x => x != null) });
const walk = el => el && typeof el === 'object' ? [el, ...el.children.flatMap(walk)] : [];
const source = fs.readFileSync(new URL('../public/thread-destinations.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '').replace(/export /g, '');
const draw = vm.runInNewContext(source + '\nthreadDestinationsForm', { h });

for (const value of [undefined, 'warn', 'require']) {
  test(`topic destinations form selects ${value ?? 'default'} and saves the other choice`, () => {
    const forms = new Map(), sent = [];
    const ctx = { ui: { form: k => forms.get(k), setForm: (k, v) => forms.set(k, v), patchForm: (k, v) => forms.set(k, { ...forms.get(k), ...v }) }, send: (msg, options) => sent.push({ msg, options }) };
    const cell = { id: 'one', threadDestinations: value };
    let tree = draw(ctx, cell);
    const options = walk(tree).filter(el => el.tag === 'option');
    assert.deepEqual(Array.from(options, el => el.children[0]), ['Warn', 'Require']);
    assert.equal(options.find(el => el.attrs.selected).attrs.value, value ?? 'warn');
    const next = value === 'require' ? 'warn' : 'require';
    walk(tree).find(el => el.tag === 'select').attrs.onchange({ target: { value: next } });
    tree = draw(ctx, cell);
    tree.attrs.onsubmit({ preventDefault() {} });
    tree.attrs.onsubmit({ preventDefault() {} });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].msg.type, 'hive-thread-destinations');
    assert.equal(sent[0].msg.cellId, 'one');
    assert.equal(sent[0].msg.value, next);
    sent[0].options.onReply({ ok: false, error: 'Save failed' });
    assert.ok(walk(draw(ctx, cell)).some(el => el.children.includes('Save failed')));
    draw(ctx, cell).attrs.onsubmit({ preventDefault() {} });
    sent[1].options.onReply({ ok: true });
    assert.ok(walk(draw(ctx, cell)).some(el => el.children.includes('Topic destinations saved.')));
  });
}

test('title similarity matches paraphrases and ignores weak overlaps', () => {
  assert.ok(titleSimilarity('Duplicate topics keep appearing in the hive', 'Duplicate topic keeps appearing in hive') >= 0.65);
  assert.ok(titleSimilarity('Still seeing threads being spawned for similar discussions…', 'Threads being spawned for similar discussions') >= 0.65);
  assert.equal(titleSimilarity('Merge approval for PR', 'Merge approval for PR'), 1);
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
