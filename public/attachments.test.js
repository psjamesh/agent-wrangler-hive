import test from 'node:test';
import assert from 'node:assert/strict';
import { imageSources, sourceToFrame, imageMimeOf } from './clipboard-images.js';
import { ACCEPT } from './attachment-kinds.js';
import { imageComposer, imageDraft, messageImages } from './attachments.js';
import { requestCard, requestList } from './requests.js';

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.events = {}; this.style = {}; this.dataset = {}; this.classList = { add() {}, remove() {} }; }
  setAttribute(k, v) { this.attributes[k] = v; if (k === 'data-focus-key') this.dataset.focusKey = v; if (k === 'disabled') this.disabled = true; }
  addEventListener(k, fn) { (this.events[k] ||= []).push(fn); }
  fire(k, props = {}) { const e = { preventDefault() { this.prevented = true; }, stopPropagation() {}, ...props }; for (const fn of this.events[k] || []) fn(e); this['on' + k]?.(e); return e; }
  append(...nodes) { this.children.push(...nodes); for (const n of nodes) if (n instanceof Element) { n.parent = this; n.isConnected = true; } }
  querySelectorAll(selector) { return descendants(this).slice(1).filter(el => el.tagName === selector); }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  showModal() { this.open = true; }
  close() { this.open = false; this.fire('close'); }
  focus() { document.activeElement = this; }
  click() { this.fire('click'); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((n) => n !== this); this.isConnected = false; }
}
const descendants = (el) => [el, ...el.children.filter((n) => n instanceof Element).flatMap(descendants)];
function dom(t) {
  const before = { document: globalThis.document, Node: globalThis.Node };
  globalThis.Node = Element;
  globalThis.document = { createElement: (tag) => new Element(tag), createTextNode: (text) => String(text), querySelector: () => null, querySelectorAll: () => [], body: new Element('body') };
  t.after(() => Object.assign(globalThis, before));
}
const settle = () => new Promise((r) => setImmediate(r));
const png = () => Object.assign(new Blob(['original bytes'], { type: 'image/png' }), { name: 'shot.png' });

test('clipboard finds pasted files, Finder items and readable image sources without local paths', () => {
  const file = png();
  assert.equal(imageSources({ files: [file] })[0].file, file);
  assert.equal(imageSources({ items: [{ kind: 'file', getAsFile: () => file }] })[0].file, file);
  const dt = (html) => ({ getData: (type) => type === 'text/html' ? html : '' });
  assert.deepEqual(imageSources(dt('<img src="file:///private/x.png"><img src="blob:secret"><img src="https://example.com/a.png">')), [{ src: 'https://example.com/a.png' }]);
});

test('staging sends allowed original bytes without re-encoding and refuses unsupported or large images', async () => {
  const frame = await sourceToFrame({ file: png() });
  assert.equal(frame.mime, 'image/png');
  assert.equal(Buffer.from(frame.dataBase64, 'base64').toString(), 'original bytes');
  await assert.rejects(sourceToFrame({ file: new Blob(['<svg/>'], { type: 'image/svg+xml' }) }), /PNG/);
  await assert.rejects(sourceToFrame({ file: { type: 'image/png', size: 5 * 1024 * 1024 + 1 } }), /5 MB/);
});

test('HEIC photos stage by type or extension with their own size limit', async () => {
  for (const ext of ['.heic', '.heif', 'image/heic', 'image/heif']) assert.ok(ACCEPT.split(',').includes(ext), ext);
  assert.equal(imageMimeOf({ type: 'image/heic', name: 'a.heic' }), 'image/heic');
  assert.equal(imageMimeOf({ type: '', name: 'IMG_1.HEIC' }), 'image/heic');
  assert.equal(imageMimeOf({ type: 'application/octet-stream', name: 'IMG_1.heif' }), 'image/heif');
  assert.equal(imageMimeOf({ type: 'application/octet-stream', name: 'a.png' }), null);
  const heic = Object.assign(new Blob(['heic bytes'], { type: 'image/heic' }), { name: 'IMG_1.heic' });
  assert.equal((await sourceToFrame({ file: heic })).mime, 'image/heic');
  await assert.rejects(sourceToFrame({ file: { type: 'image/heic', name: 'a.heic', size: 15 * 1024 * 1024 + 1 } }), /15 MB/);
  const big = Object.assign(new Blob([new Uint8Array(6 * 1024 * 1024)], { type: 'image/heic' }), { name: 'big.heic' });
  assert.equal((await sourceToFrame({ file: big })).mime, 'image/heic');
});

test('paste stages a tray, blocks Send until bytes are read and preserves it across redraws', async (t) => {
  dom(t);
  const ui = {}, key = 'cell:new', images = imageDraft(ui, key);
  let finish, blocked;
  const file = { name: 'before.png', type: 'image/png', size: 1, arrayBuffer: () => new Promise((r) => { finish = r; }) };
  const textarea = new Element('textarea'), root = new Element('div');
  imageComposer({ ui, key, textarea, root, onChange: () => { blocked = images.busy(); } });
  const paste = textarea.fire('paste', { clipboardData: { files: [file] } });
  assert.equal(paste.prevented, true); assert.equal(blocked, true);
  const next = imageComposer({ ui, key, textarea: new Element('textarea'), root: new Element('div'), onChange: () => { blocked = images.busy(); } });
  assert.equal(descendants(next).some((el) => el.attributes['aria-label'] === 'Image description'), true);
  finish(new Uint8Array([1]).buffer); await settle();
  assert.equal(blocked, false); assert.equal(images.frames()[0].alt, 'before.png');
  const alt = descendants(next).find((el) => el.attributes['aria-label'] === 'Image description');
  alt.value = 'Settings before'; alt.fire('input');
  assert.equal(images.frames()[0].alt, 'Settings before');
  const sent = images.snapshot(); images.clear(sent); assert.deepEqual(images.frames(), []);
});

test('drop caps the tray at four and remove does not revive an unfinished image', async (t) => {
  dom(t); const ui = {}, key = 'reply', images = imageDraft(ui, key), root = new Element('div');
  let finish;
  const file = { name: 'slow.png', type: 'image/png', size: 1, arrayBuffer: () => new Promise((r) => { finish = r; }) };
  const panel = imageComposer({ ui, key, textarea: new Element('textarea'), root, onChange() {} });
  root.fire('drop', { dataTransfer: { types: ['Files'], files: [file, png(), png(), png(), png()] } });
  assert.equal(images.snapshot().length, 4);
  const remove = descendants(panel).find((el) => el.attributes['aria-label'] === 'Remove slow.png'); remove.fire('click');
  finish(new Uint8Array([1]).buffer); await settle();
  assert.equal(images.frames().length, 3); assert.equal(images.busy(), false);
});

test('thumbnail requests are deferred and opening a message uses full replies, arrows and Escape', async (t) => {
  dom(t); const ui = {}, requests = [];
  const ctx = { send(msg, options) { requests.push(msg); options.onReply({ ok: true, mime: 'image/png', dataBase64: 'AQ==' }); } };
  const m = { id: 'msg_test', attachments: [{ file: 'a.png', alt: 'Before' }, { file: 'b.png', alt: 'After' }] };
  const row = messageImages(m, { id: 'cell_test' }, ui, ctx);
  assert.equal(requests.length, 0); await settle(); assert.equal(requests.length, 2);
  assert.equal(row.children[0].children[0].attributes.alt, 'Before');
  row.children[0].fire('click');
  const dialog = document.body.children[0]; assert.equal(dialog.open, true);
  await settle(); assert.equal(requests.at(-1).full, true); assert.equal(requests.at(-1).file, 'a.png');
  dialog.fire('keydown', { key: 'ArrowRight' }); await settle(); assert.equal(requests.at(-1).file, 'b.png');
  assert.equal(dialog.fire('keydown', { key: 'Escape' }).prevented, true); assert.equal(dialog.isConnected, false);
});


test('R5: closing after a redraw restores focus by logical thumbnail identity', async (t) => {
  dom(t); const ui = {}, requests = [];
  const ctx = { send(msg, options) { requests.push(msg); assert.equal(options.quiet, true); options.onReply({ ok: true, mime: 'image/png', dataBase64: 'AQ==' }); } };
  const m = { id: 'msg_focus', attachments: [{ file: 'a.png', alt: 'Before' }] };
  const row = messageImages(m, { id: 'cell_test' }, ui, ctx); await settle();
  const old = row.children[0]; old.isConnected = true; old.focus(); old.fire('click');
  const dialog = document.body.children[0];
  const close = descendants(dialog).find((el) => el.attributes['aria-label'] === 'Close image (Escape)');
  assert.equal(document.activeElement, close);
  const replacement = new Element('button'); replacement.dataset.focusKey = old.dataset.focusKey; replacement.isConnected = true;
  old.isConnected = false;
  document.querySelectorAll = () => [replacement];
  await settle(); dialog.fire('keydown', { key: 'Escape' });
  assert.equal(document.activeElement, replacement);
});

test('R4: browser observation fetches only nearby thumbnails and uses quiet replies', async (t) => {
  dom(t); const before = globalThis.IntersectionObserver; t.after(() => { globalThis.IntersectionObserver = before; });
  let observe;
  globalThis.IntersectionObserver = class { constructor(fn) { observe = fn; } observe() {} unobserve() {} disconnect() {} };
  const requests = [], ui = {};
  const row = messageImages({ id: 'msg_lazy', attachments: [{ file: 'a.png' }, { file: 'b.png' }] }, { id: 'cell_test' }, ui, { send(msg, options) { requests.push(msg); assert.equal(options.quiet, true); options.onReply({ ok: true, mime: 'image/jpeg', dataBase64: 'AQ==' }); } });
  for (const el of row.children) el.isConnected = true;
  await settle(); assert.equal(requests.length, 0);
  observe([{ target: row.children[0], isIntersecting: true }, { target: row.children[1], isIntersecting: false }]);
  await settle(); assert.equal(requests.length, 1);
  assert.equal(requests[0].file, 'a.png');
});

test('retained textarea and composer paste/drop handlers stage each image once after redraw', async t => {
  dom(t);
  const ui = {}, key = 'retained', textarea = new Element('textarea'), root = new Element('div');
  for (let i = 0; i < 3; i++) imageComposer({ ui, key, textarea, root, onChange() {} });
  textarea.fire('paste', { clipboardData: { files: [png()] } });
  root.fire('drop', { dataTransfer: { types: ['Files'], files: [png()] } });
  await settle();
  assert.equal(imageDraft(ui, key).frames().length, 2);
});


test('pasting text with emojis keeps the text and attaches no emoji images', async t => {
  dom(t);
  const clip = (data, files = []) => ({ files, getData: (type) => data[type] || '' });
  const text = 'Ship it 🚀 thanks 🙏';
  const html = '<p>Ship it <img src="https://example.com/rocket.png" alt="🚀"> thanks <img src="https://example.com/pray.png"></p>';
  const cases = [
    clip({ 'text/plain': text, 'text/html': html }),
    clip({ 'text/plain': text, 'text/html': html }, [png()]),
    { items: [{ kind: 'file', getAsFile: () => png() }], getData: (type) => type === 'text/plain' ? text : '' },
  ];
  for (const [i, clipboardData] of cases.entries()) {
    const ui = {}, key = `emoji-${i}`, textarea = new Element('textarea');
    imageComposer({ ui, key, textarea, root: new Element('div'), onChange() {} });
    assert.equal(imageSources(clipboardData).length > 0, true);
    assert.equal(textarea.fire('paste', { clipboardData }).prevented, undefined);
    await settle();
    assert.equal(imageDraft(ui, key).snapshot().length, 0);
  }
});

test('image-only and Finder file pastes still attach', async t => {
  dom(t);
  for (const [key, clipboardData] of [
    ['only', { files: [png()], getData: () => '' }],
    ['finder', { files: [png()], getData: (type) => type === 'text/plain' ? 'shot.png' : '' }],
    ['html', { getData: (type) => type === 'text/html' ? '<img src="https://example.com/a.png">' : '' }],
  ]) {
    const ui = {}, textarea = new Element('textarea');
    imageComposer({ ui, key, textarea, root: new Element('div'), onChange() {} });
    assert.equal(textarea.fire('paste', { clipboardData }).prevented, true, key);
    assert.equal(imageDraft(ui, key).snapshot().length, 1, key);
  }
});


for (const list of [false, true]) test(`request images render in ${list ? 'Needs you list' : 'card'} and open the original in the shared viewer`, async t => {
  dom(t);
  const ui = { draftFor: () => '' }, sent = [];
  const ctx = { busy: () => false, send(msg, options) { sent.push(msg); options.onReply({ ok: true, mime: 'image/png', dataBase64: 'AQ==' }); } };
  const r = { id: 'hreq_image', messageId: 'msg_image', title: 'Review settings', body: 'See attached screenshot.', audience: 'human', state: 'open', attachments: [{ file: 'screen.png', alt: 'Settings before the change' }] };
  const cell = { id: 'cell', requests: { [r.id]: r } };
  const root = list ? requestList({ cell, kind: 'needs', ui, ctx }) : requestCard(r, { cell, ui, ctx });
  await settle();
  const images = descendants(root).filter(el => el.tagName === 'img');
  assert.equal(images.length, 1);
  assert.equal(images[0].attributes.alt, 'Settings before the change');
  assert.deepEqual(sent, [{ type: 'hive-image', cellId: 'cell', messageId: 'msg_image', file: 'screen.png', full: false }]);
  const thumb = descendants(root).find(el => el.attributes['aria-label'] === 'Open Settings before the change');
  thumb.fire('click'); await settle();
  assert.equal(sent.at(-1).full, true);
  assert.equal(sent.at(-1).messageId, r.messageId);
  const dialog = document.body.children[0];
  assert.equal(dialog.open, true);
  assert.equal(descendants(dialog).find(el => el.tagName === 'img').attributes.alt, 'Settings before the change');
  dialog.fire('keydown', { key: 'Escape' });
  assert.equal(dialog.isConnected, false);
});

test('private queen-stage request cards do not load images in human views', async t => {
  dom(t);
  let count = 0;
  const r = { id: 'private', audience: 'queen', attachments: [{ file: 'screen.png' }] };
  assert.equal(requestCard(r, { cell: { id: 'cell' }, ui: {}, ctx: { send() { count++; } } }), null);
  await settle();
  assert.equal(count, 0);
});

const textFile = (name, body, type = '') => ({ name, type, size: new TextEncoder().encode(body).length, arrayBuffer: async () => new TextEncoder().encode(body).buffer });

test('the composer stages text, JSON, JSONL and PDF files as chips and refuses other types', async t => {
  dom(t);
  const ui = {}, key = 'files', drafts = imageDraft(ui, key), root = new Element('div');
  const panel = imageComposer({ ui, key, textarea: new Element('textarea'), root, onChange() {} });
  root.fire('drop', { dataTransfer: { types: ['Files'], files: [textFile('notes.md', '# Hi'), textFile('logo.svg', '<svg/>', 'image/svg+xml'), textFile('events.jsonl', '{}'), textFile('report.pdf', '%PDF-1.4', 'application/pdf')] } });
  await settle();
  assert.deepEqual(drafts.frames().map(f => [f.name, f.mime, f.alt]), [['notes.md', 'text/markdown', 'notes.md'], ['events.jsonl', 'application/x-ndjson', 'events.jsonl'], ['report.pdf', 'application/pdf', 'report.pdf']]);
  assert.equal(Buffer.from(drafts.frames()[0].dataBase64, 'base64').toString(), '# Hi');
  assert.equal(descendants(panel).some(el => el.attributes['aria-label'] === 'Image description'), false);
  assert.equal(descendants(panel).filter(el => el.attributes.class === 'hive-file-chip').length, 3);
  const error = descendants(panel).find(el => el.attributes.class === 'hive-image-error');
  assert.match(error.textContent, /logo\.svg: use PNG, JPEG, GIF, WebP, HEIC, \.txt/);
  const picker = descendants(panel).find(el => el.tagName === 'input' && el.attributes.type === 'file');
  for (const ext of ['.txt', '.md', '.log', '.csv', '.json', '.jsonl', '.pdf', '.png']) assert.ok(picker.attributes.accept.split(',').includes(ext), ext);
  assert.equal(picker.attributes.accept.includes('svg'), false);
});

test('the composer enforces the 10 MB file and 20 MB message limits before reading bytes', async t => {
  dom(t);
  const ui = {}, key = 'limits', drafts = imageDraft(ui, key), root = new Element('div');
  let reads = 0;
  const big = (name, size) => ({ name, type: 'text/plain', size, arrayBuffer: async () => { reads++; return new ArrayBuffer(1); } });
  const panel = imageComposer({ ui, key, textarea: new Element('textarea'), root, onChange() {} });
  root.fire('drop', { dataTransfer: { types: ['Files'], files: [big('huge.txt', 10 * 1024 * 1024 + 1), big('a.txt', 9 * 1024 * 1024), big('b.txt', 9 * 1024 * 1024), big('c.txt', 3 * 1024 * 1024)] } });
  await settle();
  assert.deepEqual(drafts.snapshot().map(i => i.name), ['a.txt', 'b.txt']);
  assert.equal(reads, 2);
  const error = descendants(panel).find(el => el.attributes.class === 'hive-image-error').textContent;
  assert.match(error, /huge\.txt: File is over 10 MB/);
  assert.match(error, /c\.txt: a message holds at most 20 MB/);
});

test('file attachments render as chips: text opens as plain text, every file downloads without an HTML type', async t => {
  dom(t);
  const before = { URL: globalThis.URL }, blobs = [];
  globalThis.URL = { createObjectURL: blob => { blobs.push(blob); return `blob:test/${blobs.length}`; }, revokeObjectURL() {} };
  t.after(() => Object.assign(globalThis, before));
  const sent = [], payload = { 'notes.md': '<script>alert(1)</script>', 'report.pdf': '%PDF-1.4' };
  const ctx = { send(msg, options) { sent.push({ msg, quiet: options.quiet }); options.onReply({ ok: true, mime: 'x', dataBase64: Buffer.from(payload[msg.file]).toString('base64') }); } };
  const m = { id: 'msg_files', attachments: [{ file: 'notes.md', alt: 'notes.md', mime: 'text/markdown', size: 26 }, { file: 'report.pdf', alt: 'report.pdf', mime: 'application/pdf', size: 2048, warning: undefined }, { file: 'events.jsonl', alt: 'events.jsonl', mime: 'application/x-ndjson', size: 9, warning: '1 line is not valid JSON (first: line 2)' }] };
  const row = messageImages(m, { id: 'cell' }, {}, ctx);
  await settle();
  assert.equal(sent.length, 0, 'files are never prefetched');
  assert.equal(descendants(row).some(el => el.tagName === 'img'), false);
  const label = el => el.attributes['aria-label'];
  const buttons = descendants(row).filter(el => el.tagName === 'button').map(label);
  assert.deepEqual(buttons, ['Open notes.md', 'Download notes.md', 'Download report.pdf', 'Open events.jsonl', 'Download events.jsonl']);
  assert.ok(descendants(row).some(el => el.attributes.class === 'hive-warning' && el.children.join('').includes('1 line is not valid JSON')));
  descendants(row).find(el => label(el) === 'Open notes.md').fire('click');
  await settle();
  assert.deepEqual(sent[0], { msg: { type: 'hive-image', cellId: 'cell', messageId: 'msg_files', file: 'notes.md', full: true }, quiet: true });
  const dialog = document.body.children.find(el => el.tagName === 'dialog');
  const pre = descendants(dialog).find(el => el.tagName === 'pre');
  assert.equal(pre.textContent, '<script>alert(1)</script>');
  assert.equal(descendants(dialog).some(el => el.tagName === 'script'), false);
  dialog.fire('keydown', { key: 'Escape' });
  descendants(row).find(el => label(el) === 'Download notes.md').fire('click');
  descendants(row).find(el => label(el) === 'Download report.pdf').fire('click');
  await settle();
  assert.deepEqual(blobs.map(b => b.type), ['text/plain;charset=utf-8', 'application/octet-stream']);
  assert.equal(await blobs[1].text(), '%PDF-1.4');
});

test('request answers stage files and send them with the answer', async t => {
  dom(t);
  const drafts = new Map();
  const ui = { draftFor: k => drafts.get(k) || '', setDraftFor: (k, v) => drafts.set(k, v), draftRev: () => 1, clearDraftIf() {}, setForm() {} };
  const sent = [];
  const ctx = { busy: () => false, notice() {}, send(msg, options) { sent.push(msg); options.onReply({ ok: true }); } };
  const r = { id: 'hreq_files', messageId: 'msg_q', title: 'Send logs?', body: 'Attach them.', audience: 'human', state: 'open', revision: 1, routeRevision: 1, contentRevision: 1 };
  const card = requestCard(r, { cell: { id: 'cell', requests: { [r.id]: r } }, ui, ctx });
  card.fire('drop', { dataTransfer: { types: ['Files'], files: [textFile('run.log', 'boom')] } });
  await settle();
  drafts.set(`request:${r.id}`, 'Here');
  descendants(card).find(el => el.attributes['data-focus-key'] === `request-submit:${r.id}`).fire('click');
  assert.equal(sent[0].type, 'hive-request-answer');
  assert.deepEqual(sent[0].images.map(i => [i.name, i.mime, i.alt]), [['run.log', 'text/plain', 'run.log']]);
  assert.equal(imageDraft(ui, `request:${r.id}`).snapshot().length, 0);
  const answered = { ...r, state: 'answered', answer: { author: 'human', text: 'Here', attachmentId: 'msg_answer', attachments: [{ file: 'run.log', alt: 'run.log', mime: 'text/plain', size: 4 }] }, delivery: { state: 'delivered' } };
  const done = requestCard(answered, { cell: { id: 'cell', requests: { [r.id]: answered } }, ui, ctx });
  assert.ok(descendants(done).some(el => el.attributes['aria-label'] === 'Download run.log'));
});

test('a zero-byte text file opens empty and downloads instead of showing as unavailable', async t => {
  dom(t);
  const before = { URL: globalThis.URL }, blobs = [];
  globalThis.URL = { createObjectURL: blob => { blobs.push(blob); return 'blob:test/empty'; }, revokeObjectURL() {} };
  t.after(() => Object.assign(globalThis, before));
  const notices = [];
  const ctx = { notice: (text) => notices.push(text), send(msg, options) { options.onReply({ ok: true, mime: 'text/plain', dataBase64: '' }); } };
  const row = messageImages({ id: 'msg_empty', attachments: [{ file: 'empty.txt', alt: 'empty.txt', mime: 'text/plain', size: 0 }] }, { id: 'cell' }, {}, ctx);
  descendants(row).find(el => el.attributes['aria-label'] === 'Open empty.txt').fire('click');
  await settle();
  const dialog = document.body.children.find(el => el.tagName === 'dialog');
  assert.equal(descendants(dialog).find(el => el.tagName === 'pre').textContent, '');
  dialog.fire('keydown', { key: 'Escape' });
  descendants(row).find(el => el.attributes['aria-label'] === 'Download empty.txt').fire('click');
  await settle();
  assert.equal(blobs.length, 1);
  assert.equal(blobs[0].size, 0);
  assert.deepEqual(notices, []);
});
