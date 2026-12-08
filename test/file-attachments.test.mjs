import { schema } from './helpers/host-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MetadataStore } from '../server/metadata-store.js';
import * as requests from '../server/requests.js';
import { attachmentsInbox, messageDir, readAttachment, attachmentThumbnail, cleanupOrphanAttachments, MAX_FILE_BYTES } from '../server/attachments.js';
import { publish as rawPublish, recordHumanInput, cellContextConversation, deliveryText } from '../server/conversation.js';
import { resolveCaller } from '../server/access.js';
import { configHandlers } from '../server/handlers.js';
import { createWithTopic, publishWithTopic } from './helpers/destinations.mjs';
const publish = publishWithTopic(rawPublish);
const createRequest = createWithTopic((...a) => requests.createRequest(...a));

const queen = '11111111-1111-4111-8111-111111111111';
const worker = '22222222-2222-4222-8222-222222222222';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\n%%EOF\n');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=', 'base64');
const b64 = (s) => Buffer.from(s).toString('base64');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const metadata = new MetadataStore({ file: path.join(root, 'metadata.json') });
  metadata.mutate(d => { d.cells.cell = { id: 'cell', taskId: 'task', enabled: true, queenSessionId: queen, queenGeneration: 1 }; });
  const members = new Map([[queen, { sessionId: queen, taskId: 'task' }], [worker, { sessionId: worker, taskId: 'task' }]]);
  const sent = [];
  const rt = { paths: { root }, metadata, pendingParticipants: new Map(), changed() {}, log() {}, snapshots: { graph: { beads: {} }, current: { error: 'Beads unavailable' } } };
  const host = { schema, stores: { hive: rt }, sessions: { get: id => members.get(id) }, tasks: { forSession: id => ({ taskId: members.get(id)?.taskId }) }, deliver: async (id, text) => { sent.push({ id, text }); return { mode: 'live' }; } };
  rt.host = host;
  const actor = () => resolveCaller(rt, host, queen, 'cell');
  const inboxOf = (id) => attachmentsInbox(rt, 'cell', id);
  const put = async (file, bytes, id = queen) => fs.writeFileSync(path.join(await inboxOf(id), file), bytes);
  const send = (attachments) => publish(rt, actor(), { text: 'See attached', attachments });
  const human = (images) => recordHumanInput(rt, { cellId: 'cell', text: 'Files for you', images });
  const read = async (messageId, file, full = true) => {
    let reply;
    await configHandlers.find(h => h.type === 'hive-image').handler({ cellId: 'cell', messageId, file, full }, host, out => { reply = out; });
    return reply;
  };
  return { rt, host, sent, actor, put, send, human, read, inboxOf };
}

test('agents attach text, Markdown, log, CSV, JSON, JSONL and PDF files with sizes and readable paths', async t => {
  const f = fixture(t);
  const files = { 'notes.txt': 'plain ✓', 'plan.md': '# Plan\n<script>alert(1)</script>', 'run.log': 'line 1\n', 'rows.csv': 'a,b\n1,2\n' };
  for (const [name, body] of Object.entries(files)) await f.put(name, Buffer.from(body));
  const out = await f.send(Object.keys(files).map(file => ({ file })));
  const message = f.rt.metadata.read().conversation.cell.find(m => m.id === out.message_id);
  assert.deepEqual(message.attachments.map(a => [a.file, a.mime, a.size]), [['notes.txt', 'text/plain', Buffer.byteLength(files['notes.txt'])], ['plan.md', 'text/markdown', Buffer.byteLength(files['plan.md'])], ['run.log', 'text/plain', 7], ['rows.csv', 'text/csv', 8]]);
  await f.put('data.json', Buffer.from('{"ok":true}')); await f.put('events.jsonl', Buffer.from('{"a":1}\n\n{"b":2}\n')); await f.put('report.pdf', PDF);
  const more = await f.send([{ file: 'data.json' }, { file: 'events.jsonl' }, { file: 'report.pdf', alt: 'Quarterly report' }]);
  const kept = f.rt.metadata.read().conversation.cell.find(m => m.id === more.message_id).attachments;
  assert.deepEqual(kept.map(a => a.mime), ['application/json', 'application/x-ndjson', 'application/pdf']);
  assert.equal(kept.some(a => a.warning), false);
  const pdf = await readAttachment(f.rt, 'cell', more.message_id, 'report.pdf');
  assert.equal(pdf.mime, 'application/pdf');
  assert.deepEqual(pdf.bytes, PDF);
  assert.equal(await attachmentThumbnail(f.rt, 'cell', more.message_id, 'report.pdf'), null);
  const context = await cellContextConversation(f.rt, f.host, f.actor());
  const shaped = context.conversation.find(m => m.message_id === more.message_id);
  assert.equal(shaped.attachments[2].file_path, path.join(messageDir(f.rt, 'cell', more.message_id), 'report.pdf'));
  assert.equal(fs.readFileSync(shaped.attachments[2].file_path).toString(), PDF.toString());
});

test('content must match the extension; SVG, HTML and unknown types are refused', async t => {
  const f = fixture(t);
  const cases = [
    ['fake.pdf', Buffer.from('<html>not a pdf</html>'), /PDF signature/],
    ['bad.txt', Buffer.from([0xff, 0xfe, 0x41]), /UTF-8/],
    ['nul.log', Buffer.from('a\0b'), /NUL/],
    ['bad.json', Buffer.from('{"a":'), /not valid JSON/],
    ['bad.md', Buffer.from([0xc3, 0x28]), /UTF-8/],
    ['shot.svg', Buffer.from('<svg/>'), /bare/],
    ['page.html', Buffer.from('<p>x</p>'), /bare/],
    ['page.htm', Buffer.from('<p>x</p>'), /bare/],
    ['run.sh', Buffer.from('echo'), /bare/],
  ];
  for (const [file, bytes, error] of cases) {
    await f.put(file, bytes);
    await assert.rejects(f.send([{ file }]), e => e.message.includes(file) && error.test(e.message), file);
  }
  assert.equal((f.rt.metadata.read().conversation.cell || []).length, 0);
});

test('JSONL lines that do not parse are kept with a warning that agents see', async t => {
  const f = fixture(t);
  await f.put('events.jsonl', Buffer.from('{"a":1}\nnot json\n{"b":2}\n{"truncated":\n'));
  const out = await f.send([{ file: 'events.jsonl' }]);
  const message = f.rt.metadata.read().conversation.cell.find(m => m.id === out.message_id);
  assert.equal(message.attachments[0].warning, '2 lines are not valid JSON (first: line 2)');
  const text = deliveryText({ cell: { queenSessionId: queen }, taskName: 'Task', message, attachmentDir: messageDir(f.rt, 'cell', out.message_id) });
  assert.match(text, /File: events\.jsonl \[warning: 2 lines are not valid JSON \(first: line 2\)\] \(.*\/events\.jsonl\)/);
});

test('per-file and per-message size limits hold for files and images together', async t => {
  const f = fixture(t);
  await f.put('big.txt', Buffer.alloc(MAX_FILE_BYTES + 1, 'a'));
  await assert.rejects(f.send([{ file: 'big.txt' }]), /10 MB/);
  await f.put('limit.txt', Buffer.alloc(MAX_FILE_BYTES, 'a'));
  await assert.doesNotReject(f.send([{ file: 'limit.txt' }]));
  await f.put('one.log', Buffer.alloc(8 * 1024 * 1024, 'a'));
  await f.put('two.log', Buffer.alloc(8 * 1024 * 1024, 'b'));
  await f.put('three.log', Buffer.alloc(8 * 1024 * 1024, 'c'));
  await assert.rejects(f.send([{ file: 'one.log' }, { file: 'two.log' }, { file: 'three.log' }]), /20 MB/);
  await f.put('a.txt', Buffer.from('a'));
  await assert.rejects(f.send(Array(5).fill({ file: 'a.txt' })), /at most 4 files/);
  assert.equal(f.rt.metadata.read().conversation.cell.length, 1);
});

test('human files keep a sanitised original name, dedupe within a message and validate like agent files', async t => {
  const f = fixture(t);
  const out = await f.human([
    { mime: 'text/plain', name: 'notes.txt', dataBase64: b64('first'), alt: 'notes.txt' },
    { mime: 'text/plain', name: 'notes.txt', dataBase64: b64('second'), alt: 'notes.txt' },
    { mime: 'application/pdf', name: '../../etc/Quarterly report (final).pdf', dataBase64: PDF.toString('base64'), alt: 'Quarterly report (final).pdf' },
    { mime: 'image/png', name: 'shot.png', dataBase64: PNG.toString('base64'), alt: 'Screenshot' },
  ]);
  assert.deepEqual(out.attachments.map(a => a.file), ['notes.txt', 'notes-2.txt', 'etc-Quarterly-report-final-.pdf', 'image-4.png']);
  assert.equal(out.attachments[2].alt, 'Quarterly report (final).pdf');
  assert.deepEqual((await readAttachment(f.rt, 'cell', out.id, 'notes-2.txt')).bytes, Buffer.from('second'));
  for (const images of [
    [{ mime: 'text/html', name: 'page.html', dataBase64: b64('<p>x</p>') }],
    [{ mime: 'text/plain', name: 'page.pdf.html', dataBase64: b64('x') }],
    [{ mime: 'image/svg+xml', name: 'logo.svg', dataBase64: b64('<svg/>') }],
    [{ mime: 'application/pdf', name: 'fake.pdf', dataBase64: b64('<script>') }],
    [{ mime: 'application/json', name: 'data.json', dataBase64: b64('{oops') }],
    [{ mime: 'text/plain', name: 'big.txt', dataBase64: Buffer.alloc(MAX_FILE_BYTES + 1, 'a').toString('base64') }],
  ]) await assert.rejects(f.human(images), JSON.stringify(images).slice(0, 80));
  assert.equal(f.rt.metadata.read().conversation.cell.length, 1);
});

test('the human reads whole files but never a file thumbnail', async t => {
  const f = fixture(t);
  const out = await f.human([{ mime: 'text/markdown', name: 'plan.md', dataBase64: b64('<img src=x onerror=alert(1)>') }]);
  const full = await f.read(out.id, 'plan.md');
  assert.equal(full.mime, 'text/markdown');
  assert.equal(Buffer.from(full.dataBase64, 'base64').toString(), '<img src=x onerror=alert(1)>');
  assert.equal((await f.read(out.id, 'plan.md', false)).missing, true);
  assert.equal((await f.read(out.id, 'other.md')).missing, true);
});

test('human request answers carry files to the requester, stay readable and survive restart cleanup', async t => {
  const f = fixture(t);
  const r = await createRequest(f.rt, f.host, queen, { title: 'Send the logs?', body: 'Attach the failing run.' });
  const images = [{ mime: 'text/plain', name: 'run.log', dataBase64: b64('boom\n'), alt: 'run.log' }, { mime: 'application/x-ndjson', name: 'events.jsonl', dataBase64: b64('{"a":1}\nbad\n'), alt: 'events.jsonl' }];
  const answered = await requests.humanAnswer(f.rt, f.host, { request_id: r.id, ...{ revision: r.revision, route_revision: r.routeRevision }, text: 'Here they are', receipt: 'answer-1', images });
  const { attachmentId, attachments } = answered.answer;
  assert.match(attachmentId, /^msg_[0-9a-f]{12}$/);
  assert.deepEqual(attachments.map(a => [a.file, a.mime, a.warning || null]), [['run.log', 'text/plain', null], ['events.jsonl', 'application/x-ndjson', '1 line is not valid JSON (first: line 2)']]);
  const dir = messageDir(f.rt, 'cell', attachmentId);
  const delivered = f.sent.at(-1);
  assert.equal(delivered.id, queen);
  assert.ok(delivered.text.includes(`File: run.log (${dir}/run.log)`), delivered.text);
  assert.ok(delivered.text.includes(`File: events.jsonl [warning: 1 line is not valid JSON (first: line 2)] (${dir}/events.jsonl)`), delivered.text);
  const mine = requests.requestContext(f.rt, f.actor()).my_requests.find(x => x.id === r.id);
  assert.equal(mine.answer.attachments[0].file_path, path.join(dir, 'run.log'));
  assert.equal(fs.readFileSync(mine.answer.attachments[0].file_path, 'utf8'), 'boom\n');
  assert.equal(requests.listMine(f.rt, f.host, queen).find(x => x.id === r.id).answer.attachments[1].file_path, path.join(dir, 'events.jsonl'));
  const kept = () => fs.readdirSync(path.dirname(dir)).filter(n => n.startsWith('msg_')).sort();
  const before = kept();
  const replay = await requests.humanAnswer(f.rt, f.host, { request_id: r.id, revision: r.revision, route_revision: r.routeRevision, text: 'Here they are', receipt: 'answer-1', images });
  assert.equal(replay.answer.attachmentId, attachmentId);
  assert.deepEqual(kept(), before);
  f.rt.metadata = new MetadataStore({ file: f.rt.metadata.file });
  await cleanupOrphanAttachments(f.rt);
  assert.equal(Buffer.from((await f.read(attachmentId, 'run.log')).dataBase64, 'base64').toString(), 'boom\n');
  assert.equal((await f.read(attachmentId, 'missing.log')).missing, true);
});

test('queen answers cannot smuggle files, and a failed answer removes its files', async t => {
  const f = fixture(t);
  const r = await createRequest(f.rt, f.host, worker, { title: 'Check?', body: 'Please check.' });
  const answered = await requests.answerRequest(f.rt, f.host, queen, { request_id: r.id, revision: r.revision, route_revision: r.routeRevision, text: 'Done', images: [{ mime: 'text/plain', name: 'a.txt', dataBase64: b64('x') }] });
  assert.equal(answered.answer.attachmentId, undefined);
  const human = await createRequest(f.rt, f.host, queen, { title: 'Again?', body: 'Again.' });
  await f.inboxOf(queen);
  const before = fs.readdirSync(path.join(f.rt.paths.root, 'attachments', 'cell')).length;
  await assert.rejects(requests.humanAnswer(f.rt, f.host, { request_id: human.id, revision: human.revision, route_revision: human.routeRevision, receipt: 'r', images: [{ mime: 'text/plain', name: 'a.txt', dataBase64: b64('x') }] }), /needs some text/);
  await assert.rejects(requests.humanAnswer(f.rt, f.host, { request_id: human.id, revision: human.revision, route_revision: human.routeRevision, receipt: 'r', text: 'ok', images: [{ mime: 'application/json', name: 'a.json', dataBase64: b64('{') }] }), /not valid JSON/);
  assert.equal(fs.readdirSync(path.join(f.rt.paths.root, 'attachments', 'cell')).length, before);
  assert.equal(f.rt.metadata.read().requests[human.id].state, 'open');
});

test('a worker request file reaches the queen as a readable path and stays private until forwarded', async t => {
  const f = fixture(t);
  await f.put('trace.json', Buffer.from('{"steps":[]}'), worker);
  const r = await createRequest(f.rt, f.host, worker, { title: 'Is this trace right?', body: 'See the trace.', attachments: [{ file: 'trace.json' }] });
  const dir = messageDir(f.rt, 'cell', r.messageId);
  const note = f.sent.find(s => s.id === queen && s.text.includes(r.id));
  assert.ok(note.text.includes(`File: trace.json (${dir}/trace.json)`), note.text);
  assert.equal((await f.read(r.messageId, 'trace.json')).missing, true);
  await requests.forwardRequest(f.rt, f.host, queen, { request_id: r.id, revision: r.revision, route_revision: r.routeRevision });
  assert.equal((await f.read(r.messageId, 'trace.json')).mime, 'application/json');
});

test('zero-byte text files are kept and read back as empty, never as missing', async t => {
  const f = fixture(t);
  for (const name of ['empty.txt', 'empty.md', 'empty.csv', 'empty.jsonl']) await f.put(name, Buffer.alloc(0));
  const out = await f.send(['empty.txt', 'empty.md', 'empty.csv', 'empty.jsonl'].map(file => ({ file })));
  for (const file of ['empty.txt', 'empty.jsonl']) {
    const got = await readAttachment(f.rt, 'cell', out.message_id, file);
    assert.equal(got.bytes.length, 0, file);
  }
  const human = await f.human([{ mime: 'text/plain', name: 'blank.txt', dataBase64: '' }]);
  const reply = await f.read(human.id, 'blank.txt');
  assert.equal(reply.missing, undefined);
  assert.equal(reply.dataBase64, '');
  assert.equal(reply.mime, 'text/plain');
});

test('a supplied filename decides the type before any claimed image MIME', async t => {
  const f = fixture(t);
  const png = PNG.toString('base64');
  for (const name of ['a.pdf.html', 'logo.svg', 'run.sh']) await assert.rejects(f.human([{ mime: 'image/png', name, dataBase64: png }]), /bare/, name);
  await assert.rejects(f.human([{ mime: 'image/png', name: 'notes.txt', dataBase64: png }]), /UTF-8|NUL/);
  const named = await f.human([{ mime: 'image/png', name: 'shot.png', dataBase64: png }]);
  assert.deepEqual(named.attachments.map(a => [a.file, a.mime]), [['image-1.png', 'image/png']]);
  const pasted = await f.human([{ mime: 'image/png', dataBase64: png }]);
  assert.deepEqual(pasted.attachments.map(a => [a.file, a.mime]), [['image-1.png', 'image/png']]);
  await assert.rejects(f.human([{ mime: 'application/pdf', dataBase64: PDF.toString('base64') }]), /bare/);
});
