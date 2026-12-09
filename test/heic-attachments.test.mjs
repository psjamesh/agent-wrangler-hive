import { schema } from './helpers/host-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { MetadataStore } from '../server/metadata-store.js';
import * as requests from '../server/requests.js';
import { attachmentsInbox, messageDir, readAttachment, MAX_IMAGE_BYTES } from '../server/attachments.js';
import { isHeic, sniffImage, MAX_HEIC_BYTES, clientName } from '../server/attachment-validation.js';
import { publish as rawPublish, recordHumanInput } from '../server/conversation.js';
import { resolveCaller } from '../server/access.js';
import { createWithTopic, publishWithTopic } from './helpers/destinations.mjs';
const publish = publishWithTopic(rawPublish);
const createRequest = createWithTopic((...a) => requests.createRequest(...a));

const queen = '11111111-1111-4111-8111-111111111111';
const JPEG = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=', 'base64');
function ftyp(major, ...compatible) {
  const box = Buffer.alloc(16 + 4 * compatible.length);
  box.writeUInt32BE(box.length, 0);
  box.write('ftyp', 4, 'latin1'); box.write(major, 8, 'latin1');
  compatible.forEach((b, i) => box.write(b, 16 + 4 * i, 'latin1'));
  return Buffer.concat([box, Buffer.from('mdat-placeholder')]);
}
const HEIC = ftyp('heic', 'mif1', 'heic');

function fixture(t, convert = async (bin, args) => fs.writeFileSync(args.at(-1), JPEG)) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-heic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const metadata = new MetadataStore({ file: path.join(root, 'metadata.json') });
  metadata.mutate(d => { d.cells.cell = { id: 'cell', taskId: 'task', enabled: true, queenSessionId: queen, queenGeneration: 1 }; });
  const members = new Map([[queen, { sessionId: queen, taskId: 'task' }]]);
  const calls = [];
  const rt = { paths: { root }, metadata, pendingParticipants: new Map(), changed() {}, log() {}, snapshots: { graph: { beads: {} }, current: { error: 'Beads unavailable' } }, runSips: (bin, args, options) => { calls.push({ bin, args, options }); return convert(bin, args, options); } };
  const host = { schema, stores: { hive: rt }, sessions: { get: id => members.get(id) }, tasks: { forSession: id => ({ taskId: members.get(id)?.taskId }) }, deliver: async () => ({ mode: 'live' }) };
  rt.host = host;
  const put = async (file, bytes) => fs.writeFileSync(path.join(await attachmentsInbox(rt, 'cell', queen), file), bytes);
  const send = (attachments) => publish(rt, resolveCaller(rt, host, queen, 'cell'), { text: 'Photo', attachments });
  const human = (images) => recordHumanInput(rt, { cellId: 'cell', text: 'Photo', images });
  const stored = (id) => metadata.read().conversation.cell.find(m => m.id === id).attachments;
  return { rt, host, calls, put, send, human, stored, root };
}

test('HEIC signature needs an ftyp box with a heic, heix, mif1 or msf1 major brand and no AVIF brand', () => {
  for (const brand of ['heic', 'heix', 'mif1', 'msf1']) assert.equal(isHeic(ftyp(brand, 'heic')), true, brand);
  assert.equal(sniffImage(HEIC).mime, 'image/heic');
  for (const bytes of [ftyp('avif', 'mif1'), ftyp('mif1', 'avif'), ftyp('isom', 'heic'), PNG, JPEG, Buffer.from('xxxxftypheic'), Buffer.alloc(0)]) assert.equal(isHeic(bytes), false);
  const bad = ftyp('heic'); bad.writeUInt32BE(4096, 0);
  assert.equal(isHeic(bad), false);
});

test('an agent HEIC is converted with sips and stored only as a JPEG named after the original', async t => {
  const f = fixture(t);
  await f.put('IMG_0001.HEIC', HEIC);
  const out = await f.send([{ file: 'IMG_0001.HEIC', alt: 'Whiteboard photo' }]);
  assert.deepEqual(f.stored(out.message_id), [{ file: 'IMG_0001.jpg', alt: 'Whiteboard photo', mime: 'image/jpeg', original: 'IMG_0001.HEIC' }]);
  assert.deepEqual(fs.readdirSync(messageDir(f.rt, 'cell', out.message_id)), ['IMG_0001.jpg']);
  assert.deepEqual((await readAttachment(f.rt, 'cell', out.message_id, 'IMG_0001.jpg')).bytes, JPEG);
  assert.equal(f.calls.length, 1);
  const [{ bin, args, options }] = f.calls;
  assert.equal(bin, 'sips');
  assert.deepEqual(args.slice(0, 3), ['-s', 'format', 'jpeg']);
  assert.equal(path.basename(args[3]), 'source.heic');
  assert.equal(args[4], '--out');
  assert.equal(options.timeout, 15000);
  assert.equal(fs.existsSync(path.dirname(args[3])), false);
});

test('a converted name never collides with another file in the same message', async t => {
  const f = fixture(t);
  await f.put('photo.heic', HEIC); await f.put('photo.jpg', JPEG); await f.put('photo.heif', ftyp('mif1', 'heic'));
  const out = await f.send([{ file: 'photo.heic' }, { file: 'photo.jpg' }, { file: 'photo.heif' }]);
  assert.deepEqual(f.stored(out.message_id).map(a => [a.file, a.mime]), [['photo-2.jpg', 'image/jpeg'], ['photo.jpg', 'image/jpeg'], ['photo-3.jpg', 'image/jpeg']]);
});

test('collision-suffixed converted names stay within the 100-character limit and stay readable', async t => {
  const f = fixture(t), stem = 'a'.repeat(95);
  await f.put(`${stem}.heic`, HEIC); await f.put(`${stem}.heif`, HEIC);
  const out = await f.send([{ file: `${stem}.heic` }, { file: `${stem}.heif` }]);
  const files = f.stored(out.message_id).map(a => a.file);
  assert.deepEqual(files, [`${stem}.jpg`, `${'a'.repeat(94)}-2.jpg`]);
  for (const file of files) assert.deepEqual((await readAttachment(f.rt, 'cell', out.message_id, file)).bytes, JPEG);
});

test('a request retried with the same HEIC attachment is an idempotent dedupe', async t => {
  const f = fixture(t);
  await f.put('photo.heic', HEIC);
  const args = { title: 'Is this rack right?', body: 'See the photo.', dedupe_key: 'rack-photo', attachments: [{ file: 'photo.heic', alt: 'Photo' }] };
  const first = await createRequest(f.rt, f.host, queen, args);
  const again = await createRequest(f.rt, f.host, queen, args);
  assert.equal(again.request_id ?? again.id, first.request_id ?? first.id);
  assert.equal(f.calls.length, 1);
  await assert.rejects(createRequest(f.rt, f.host, queen, { ...args, attachments: [{ file: 'photo.jpg', alt: 'Photo' }] }), /retain their images/);
});

test('HEIC is refused clearly when sips is missing, conversion fails or the output is not a small JPEG', async t => {
  const enoent = Object.assign(new Error('spawn sips ENOENT'), { code: 'ENOENT' });
  const cases = [
    [async () => { throw enoent; }, /photo\.heic: HEIC conversion is unavailable because macOS sips was not found/],
    [async () => { throw new Error('exit 1'); }, /photo\.heic: could not convert HEIC to JPEG/],
    [async () => {}, /photo\.heic: could not convert HEIC to JPEG/],
    [async (bin, args) => fs.writeFileSync(args.at(-1), PNG), /did not produce a JPEG/],
    [async (bin, args) => { const big = Buffer.alloc(MAX_IMAGE_BYTES + 1); JPEG.copy(big); fs.writeFileSync(args.at(-1), big); }, /photo\.heic: converted JPEG is over 5 MB/],
  ];
  for (const [convert, error] of cases) {
    const f = fixture(t, convert);
    await f.put('photo.heic', HEIC);
    await assert.rejects(f.send([{ file: 'photo.heic' }]), error);
    assert.deepEqual(f.rt.metadata.read().conversation.cell || [], []);
    assert.deepEqual(fs.readdirSync(path.join(f.root, 'attachments', 'cell')), ['inbox']);
  }
});

test('HEIC input must carry the signature and fit the HEIC input limit', async t => {
  const f = fixture(t);
  await f.put('fake.heic', PNG);
  await assert.rejects(f.send([{ file: 'fake.heic' }]), /fake\.heic: .*not a HEIC\/HEIF image/);
  const big = Buffer.alloc(MAX_HEIC_BYTES + 1); HEIC.copy(big);
  await f.put('big.heic', big);
  await assert.rejects(f.send([{ file: 'big.heic' }]), /15 MB/);
  const ok = Buffer.alloc(MAX_IMAGE_BYTES + 1); HEIC.copy(ok);
  await f.put('large.heic', ok);
  assert.deepEqual(f.stored((await f.send([{ file: 'large.heic' }])).message_id).map(a => a.file), ['large.jpg']);
  assert.equal(f.calls.length, 1);
});

test('human HEIC uploads and request answers are converted and stored as JPEG', async t => {
  const f = fixture(t);
  assert.equal(clientName({ mime: 'image/heif' }, 0, new Set()), 'image-1.heic');
  const sent = await f.human([{ mime: 'image/heic', dataBase64: HEIC.toString('base64'), alt: 'IMG_1.heic' }, { mime: 'image/heif', dataBase64: HEIC.toString('base64') }]);
  assert.deepEqual(sent.attachments.map(a => [a.file, a.mime, a.alt]), [['image-1.jpg', 'image/jpeg', 'IMG_1.heic'], ['image-2.jpg', 'image/jpeg', 'image-2.heic']]);
  const r = await createRequest(f.rt, f.host, queen, { title: 'Send a photo?', body: 'Of the rack.' });
  const answered = await requests.humanAnswer(f.rt, f.host, { request_id: r.id, revision: r.revision, route_revision: r.routeRevision, text: 'Here', receipt: 'answer-heic', images: [{ mime: 'image/heic', dataBase64: HEIC.toString('base64'), alt: 'Rack' }] });
  assert.deepEqual(answered.answer.attachments.map(a => [a.file, a.mime]), [['image-1.jpg', 'image/jpeg']]);
  assert.deepEqual((await readAttachment(f.rt, 'cell', answered.answer.attachmentId, 'image-1.jpg')).bytes, JPEG);
  await assert.rejects(f.human([{ mime: 'image/heic', dataBase64: PNG.toString('base64') }]), /not a HEIC/);
});

test('real sips converts a HEIC to a stored JPEG', { skip: process.platform !== 'darwin' && 'macOS only' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-heic-real-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const png = path.join(dir, 'in.png'), heic = path.join(dir, 'in.heic');
  fs.writeFileSync(png, PNG);
  const jpg = path.join(dir, 'in.jpg');
  try {
    for (const args of [['-z', '64', '64', png], ['-s', 'format', 'jpeg', png, '--out', jpg], ['-s', 'format', 'heic', jpg, '--out', heic]]) execFileSync('sips', args, { stdio: 'ignore' });
  } catch { t.skip('sips cannot write HEIC here'); return; }
  const f = fixture(t);
  delete f.rt.runSips;
  assert.equal(isHeic(fs.readFileSync(heic)), true);
  await f.put('real.heic', fs.readFileSync(heic));
  const out = await f.send([{ file: 'real.heic' }]);
  const got = await readAttachment(f.rt, 'cell', out.message_id, 'real.jpg');
  assert.equal(sniffImage(got.bytes).mime, 'image/jpeg');
});
