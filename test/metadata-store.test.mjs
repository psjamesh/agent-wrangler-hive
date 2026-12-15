import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MetadataStore, serializeDoc } from '../server/metadata-store.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-metadata-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const timers = [];
  const file = path.join(dir, 'metadata.json');
  const open = () => new MetadataStore({
    file,
    setTimer: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
    clearTimer: timer => { if (timer) timer.cleared = true; },
  });
  const store = open();
  store.mutate(d => {
    d.cells.c1 = { id: 'c1', taskId: 't1', enabled: true };
    d.conversation.c1 = [{ id: 'm1', text: 'hello' }];
    d.workerActivity = { s1: 1 };
  });
  const stat = () => { const s = fs.statSync(file); return { ino: s.ino, mtimeMs: s.mtimeMs, size: s.size }; };
  const fire = () => { for (const timer of timers.splice(0)) if (!timer.cleared) timer.fn(); };
  const blockWrites = () => {
    fs.renameSync(file, `${file}.aside`);
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, 'occupied'), '');
    return () => { fs.rmSync(file, { recursive: true }); fs.renameSync(`${file}.aside`, file); };
  };
  return { dir, file, store, open, stat, timers, fire, blockWrites, disk: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('a mutation that changes nothing writes nothing and keeps the version', t => {
  const f = fixture(t);
  const before = f.stat(), version = f.store.version, writes = f.store.writes, doc = f.store.read();
  const out = f.store.mutate(d => {
    d.cells.c1.enabled = true;
    d.conversation.c1 = [{ id: 'm1', text: 'hello' }];
    if (d.defaultPickupProblems.c1) delete d.defaultPickupProblems.c1;
    return d.cells.c1.taskId;
  });
  assert.equal(out, 't1');
  assert.deepEqual(f.stat(), before);
  assert.equal(f.store.version, version);
  assert.equal(f.store.writes, writes);
  assert.equal(f.store.read(), doc);
});

test('a real change is written atomically and shares untouched sections', t => {
  const f = fixture(t);
  const old = f.store.read(), version = f.store.version;
  f.store.mutate(d => { d.cells.c1.enabled = false; });
  const doc = f.store.read();
  assert.notEqual(doc, old);
  assert.equal(old.cells.c1.enabled, true, 'earlier snapshots are not changed');
  assert.equal(doc.cells.c1.enabled, false);
  assert.equal(doc.conversation, old.conversation, 'untouched sections are not cloned');
  assert.equal(f.store.version, version + 1);
  assert.equal(f.disk().cells.c1.enabled, false);
  assert.deepEqual(fs.readdirSync(f.dir), ['metadata.json']);
});

test('reading a section without changing it keeps the stored object', t => {
  const f = fixture(t);
  const old = f.store.read();
  f.store.mutate(d => { d.cells.c1.enabled = false; void d.conversation.c1.length; });
  assert.equal(f.store.read().conversation, old.conversation);
});

test('a failed mutation leaves memory and disk unchanged', t => {
  const f = fixture(t);
  const before = f.stat(), doc = f.store.read();
  assert.throws(() => f.store.mutate(d => { d.cells.c1.enabled = false; d.cells.c2 = {}; throw new Error('refused'); }), /refused/);
  assert.equal(f.store.read(), doc);
  assert.equal(doc.cells.c1.enabled, true);
  assert.deepEqual(f.stat(), before);
});

test('a failed write leaves memory unchanged and throws', t => {
  const f = fixture(t);
  const doc = f.store.read(), version = f.store.version;
  const restore = f.blockWrites();
  assert.throws(() => f.store.mutate(d => { d.cells.c1.enabled = false; }));
  assert.deepEqual(fs.readdirSync(f.dir).sort(), ['metadata.json', 'metadata.json.aside']);
  restore();
  assert.equal(f.store.read(), doc);
  assert.equal(f.store.version, version);
  assert.equal(f.disk().cells.c1.enabled, true);
});

test('added, replaced and deleted top-level keys count as changes', t => {
  const f = fixture(t);
  f.store.mutate(d => { d.mergeNoticesSince = 5; });
  assert.equal(f.disk().mergeNoticesSince, 5);
  f.store.mutate(d => { d.mergeNoticesSince = 5; });
  const version = f.store.version;
  f.store.mutate(d => { delete d.mergeNoticesSince; });
  assert.equal(f.store.version, version + 1);
  assert.equal('mergeNoticesSince' in f.disk(), false);
  f.store.mutate(d => { d.externalWatches = { b1: { beadId: 'b1' } }; });
  assert.deepEqual(f.open().read().externalWatches, { b1: { beadId: 'b1' } });
});

test('settled operations are still pruned when operations change', t => {
  const f = fixture(t);
  f.store.mutate(d => { for (let i = 0; i < 505; i++) d.operations[`op${i}`] = { id: `op${i}`, state: 'applied', updatedAt: i }; });
  assert.equal(Object.keys(f.store.read().operations).length, 500);
  assert.equal(f.store.read().operations.op0, undefined);
});

test('the file keeps its formatting and reloads to the same document', t => {
  const f = fixture(t);
  f.store.mutate(d => { d.requests.hreq_000000000001 = { id: 'hreq_000000000001', state: 'open', body: 'line one\nline two', cellId: 'c1' }; d.cells.c1.note = undefined; });
  const text = fs.readFileSync(f.file, 'utf8');
  assert.equal(text, `${JSON.stringify(f.store.read(), null, 2)}\n`);
  assert.equal(serializeDoc(f.store.read()), text);
  assert.deepEqual(f.open().read(), JSON.parse(text));
});

test('deferred mutations are visible at once and saved together later', t => {
  const f = fixture(t);
  const writes = f.store.writes, version = f.store.version, before = f.stat();
  for (let i = 2; i <= 5; i++) f.store.mutate(d => { d.workerActivity.s1 = i; }, { deferWriteMs: 30_000 });
  assert.equal(f.store.read().workerActivity.s1, 5);
  assert.equal(f.store.version, version + 4);
  assert.equal(f.store.writePending, true);
  assert.deepEqual(f.stat(), before);
  assert.equal(f.timers.filter(timer => !timer.cleared).length, 1);
  f.fire();
  assert.equal(f.store.writes, writes + 1);
  assert.equal(f.store.writePending, false);
  assert.equal(f.disk().workerActivity.s1, 5);
});

test('a durable mutation also saves pending deferred changes', t => {
  const f = fixture(t);
  f.store.mutate(d => { d.workerActivity.s1 = 9; }, { deferWriteMs: 30_000 });
  const writes = f.store.writes;
  f.store.mutate(d => { d.cells.c1.enabled = false; });
  assert.equal(f.store.writes, writes + 1);
  assert.equal(f.store.writePending, false);
  assert.equal(f.timers.every(timer => timer.cleared), true);
  assert.equal(f.disk().workerActivity.s1, 9);
  assert.equal(f.disk().cells.c1.enabled, false);
});

test('a durable mutation that changes nothing still saves pending deferred changes', t => {
  const f = fixture(t);
  f.store.mutate(d => { d.workerActivity.s1 = 9; }, { deferWriteMs: 30_000 });
  const version = f.store.version;
  f.store.mutate(d => { d.cells.c1.enabled = true; });
  assert.equal(f.store.version, version);
  assert.equal(f.store.writePending, false);
  assert.equal(f.disk().workerActivity.s1, 9);
});

test('a deferred save from a stopped runtime does not write', t => {
  const f = fixture(t);
  f.store.mutate(d => { d.workerActivity.s1 = 9; }, { deferWriteMs: 30_000 });
  const before = f.stat();
  f.store.lifetime.stop();
  f.fire();
  assert.deepEqual(f.stat(), before);
  assert.equal(f.store.flush(), false);
  assert.equal(f.disk().workerActivity.s1, 1);
});

test('flush saves pending changes before the runtime stops', t => {
  const f = fixture(t);
  f.store.mutate(d => { d.workerActivity.s1 = 9; }, { deferWriteMs: 30_000 });
  assert.equal(f.store.flush(), true);
  assert.equal(f.store.flush(), false);
  assert.equal(f.disk().workerActivity.s1, 9);
});

test('a failed deferred save is retried', t => {
  const f = fixture(t);
  const logs = [];
  f.store.log = line => logs.push(line);
  f.store.mutate(d => { d.workerActivity.s1 = 9; }, { deferWriteMs: 30_000 });
  const restore = f.blockWrites();
  f.fire();
  restore();
  assert.match(logs.join('\n'), /could not save Hive metadata/);
  assert.equal(f.store.writePending, true);
  f.fire();
  assert.equal(f.disk().workerActivity.s1, 9);
});
