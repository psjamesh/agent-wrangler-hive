import test from 'node:test';
import assert from 'node:assert/strict';
import { capturePanelState, restorePanelState } from './panel-state.js';
import client, { createUi, captureScroll, restoreScroll, captureFocus, restoreFocus, resolveLink } from './client.js';
import { parseHiveLink, hiveLink } from './deep-links.js';
import { requestCard, requestList } from './requests.js';
import { cellPanels } from './cell-view.js';
import { renderConversation, earliestWaiting, startTarget } from './conversation.js';
import { createOptimistic } from './optimistic.js';

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.events = {}; this.dataset = {}; this.style = {}; this.classList = { add() {}, remove() {} }; this.value = ''; }
  setAttribute(key, value) { this.attributes[key] = value; if (key === 'checked') this.checked = true; if (key === 'data-focus-key') this.dataset.focusKey = value; if (key === 'data-pane') this.dataset.pane = value; }
  getAttribute(key) { return this.attributes[key] ?? null; }
  isEqualNode(other) {
    if (!(other instanceof Element) || this.tagName !== other.tagName || this.children.length !== other.children.length) return false;
    if (JSON.stringify(this.attributes) !== JSON.stringify(other.attributes) || JSON.stringify(this.dataset) !== JSON.stringify(other.dataset)) return false;
    return this.children.every((child, i) => child instanceof Element ? child.isEqualNode(other.children[i]) : child === other.children[i]);
  }
  focus() { document.activeElement = this; }
  addEventListener(key, fn) { (this.events[key] ||= []).push(fn); }
  removeEventListener(key, fn) { this.events[key] = (this.events[key] || []).filter(listener => listener !== fn); }
  get childNodes() { return this.children; }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children.at(-1) || null; }
  get parentNode() { return this.parentElement || null; }
  removeChild(node) { this.children.splice(this.children.indexOf(node), 1); if (node instanceof Element) node.parentElement = null; return node; }
  fire(key, props = {}) { const event = { type: key, target: this, isTrusted: true, preventDefault() {}, ...props }; for (let el = this; el; el = el.parentElement) { for (const fn of el.events[key] || []) fn(event); el['on' + key]?.(event); } }
  append(...nodes) { for (const node of nodes) { if (node instanceof Element) { node.parentElement?.removeChild(node); node.parentElement = this; } this.children.push(node); } }
  replaceChildren(...nodes) { for (const child of [...this.children]) this.removeChild(child); this.append(...nodes); }
  insertBefore(node, before) { if (node === before) return; if (node instanceof Element) { node.parentElement?.removeChild(node); node.parentElement = this; } const i = this.children.indexOf(before); this.children.splice(i < 0 ? this.children.length : i, 0, node); }
  querySelectorAll(selector) { return descendants(this).slice(1).filter((el) => selector === 'button,input,select,textarea,summary,a[href]' ? ['button', 'input', 'select', 'textarea', 'summary'].includes(el.tagName) : selector === '[data-pane][data-scroll-key]' ? el.dataset.pane !== undefined && el.dataset.scrollKey !== undefined : selector.startsWith('.') ? (el.attributes.class || '').split(' ').includes(selector.slice(1)) : el.tagName === selector); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  contains(node) { return descendants(this).includes(node); }
  get textContent() { return this.children.map((el) => el instanceof Element ? el.textContent : el).join(''); }
  set textContent(value) { this.children = [String(value)]; }
}
const descendants = (el) => [el, ...el.children.filter((el) => el instanceof Element).flatMap(descendants)];
function fixture(t, saved = {}) {
  const before = { document: globalThis.document, Node: globalThis.Node };
  globalThis.Node = Element;
  globalThis.document = { createElementNS: (_, tag) => new Element(tag), createElement: (tag) => new Element(tag), createTextNode: (text) => String(text), body: new Element('body') };
  t.after(() => Object.assign(globalThis, before));
  const values = new Map(Object.entries({ cell: 'cell_test', 'bead:cell_test': 'hive-one', ...saved }).map(([k, v]) => [k, JSON.stringify(v)]));
  const storage = { get: (k) => values.get(k), set: (k, v) => values.set(k, v), remove: (k) => values.delete(k) };
  let view;
  client.register({ api: { storage, state: () => ({ hive }) }, register(slot, contribution) { if (slot === 'view') view = contribution; } });
  const ui = createUi(), sent = [], replies = [], relationRequests = [];
  const ctx = { busy: () => false, send: (frame, opts) => { if (frame.type === 'hive-thread-relations') { relationRequests.push({ frame, opts }); return; } sent.push(frame); replies.push(opts); }, notice() {} };
  const cell = { id: 'cell_test', rootBeadId: 'hive-root', enabled: true, queenSessionId: 'queen', messages: [], threads: [] };
  const hive = { metaEpoch: 'test', beads: { 'hive-one': { id: 'hive-one', title: 'One' }, 'hive-two': { id: 'hive-two', title: 'Two' } } };
  let renderVersion = 0;
  const draw = () => { ctx.uiVersion = ++renderVersion; return renderConversation({ cell, hive, graph: { sessions: [] }, api: {}, ui, ctx }); };
  const send = (out) => { out.textarea.value = 'Hello queen'; out.textarea.fire('input'); out.composer.querySelector('.hive-btn-primary').fire('click'); return sent.at(-1); };
  return { ui, cell, hive, sent, replies, relationRequests, ctx, draw, send, storage, view };
}

function openInboxRow(f, row = f.draw().list.querySelector('.hive-topic-btn')) {
  const target = parseHiveLink(row.attributes.href);
  if (!target) { row.fire('click'); return; }
  f.ui.openDeepLink({ ...target, thread: f.cell.threads.find(t => t.id === target.threadId), messages: f.cell.messages, more: false, anchorN: Math.max(...f.cell.messages.map(m => m.n || 0)) + 1 }, f.hive.metaEpoch);
}

test('Schedules keeps navigation in the same row header as Topics', t => {
  const f = fixture(t);
  f.cell.inbox = { human: { ids: [], count: 0 }, queen: { ids: [], count: 0 } };
  const topics = f.draw();
  f.ui.setInboxView(f.cell.id, 'schedules');
  const schedules = f.draw();
  assert.equal(schedules.head.getAttribute('class'), topics.head.getAttribute('class'));
  assert.equal(schedules.head.querySelector('.hive-inbox-filters').parentElement, schedules.head);
  assert.equal(schedules.list.getAttribute('class'), 'hive-schedules');
});

test('new topics carry the selected bead as the selection and draft text change', (t) => {
  const f = fixture(t);
  let out = f.draw();
  assert.ok(out.composer.textContent.includes('About'));
  out.textarea.value = 'Unsent thought'; out.textarea.fire('input');
  f.ui.selectBead('hive-two'); out = f.draw();
  assert.equal(out.textarea.value, 'Unsent thought');
  assert.equal(f.send(out).newThread.beadId, 'hive-two');
});

test('a new topic sent with a bead selected carries it even if a re-render lands before send', (t) => {
  const f = fixture(t);
  const stale = f.draw();
  f.ui.selectBead('hive-two');
  f.draw();
  assert.equal(f.send(stale).newThread.beadId, 'hive-two');
});

test('new topics with nothing selected stay hive-wide', (t) => {
  const f = fixture(t);
  f.ui.selectBead('hive-root');
  const out = f.draw();
  assert.ok(out.composer.textContent.includes('Hive-wide'));
  assert.equal(f.send(out).newThread.beadId, null);
});

for (const inbox of [null, 'human', 'queen']) {
  test(`sending a new topic preserves the ${inbox || 'topics'} list and clears its saved draft`, (t) => {
    const f = fixture(t);
    f.cell.inbox = { human: { count: 0, ids: [], rev: 1 }, queen: { count: 0, ids: [], rev: 1 } };
    f.ui.setAllTopics(f.cell.id, true);
    f.ui.setInboxView(f.cell.id, inbox);
    const out = f.draw();
    const focusKey = out.focusKey;
    f.send(out);
    f.cell.threads = [{ id: thr, title: 'Hello queen', beadId: null, beads: [], count: 1, retained: 1, lastAt: 10 }];
    f.cell.messages = [{ id: 'h1', author: 'human', text: 'Hello queen', at: 10, n: 10, threadId: thr, response: { required: true, answers: [] } }];
    f.cell.inbox.queen = { count: 1, ids: ['h1'], rev: 2 };
    f.replies.at(-1).onReply({ ok: true, threadId: thr });
    assert.equal(f.ui.openThread(f.cell.id), null);
    assert.equal(f.ui.inboxView(f.cell.id), inbox);
    const after = f.draw();
    assert.equal(after.textarea.value, '');
    assert.equal(after.focusKey, focusKey);
    assert.equal(createUi().draftFor(`${f.cell.id}:new`), '');
    assert.ok(after.list.attributes.class.includes('hive-topics'));
    if (inbox !== 'human') assert.ok(after.list.textContent.includes('Hello queen'));
  });
}

test('a new-topic response preserves edits made while sending', (t) => {
  const f = fixture(t);
  const out = f.draw();
  f.send(out);
  out.textarea.value = 'Next thought'; out.textarea.fire('input');
  f.replies.at(-1).onReply({ ok: true, threadId: thr });
  assert.equal(f.ui.openThread(f.cell.id), null);
  assert.equal(f.draw().textarea.value, 'Next thought');
  assert.equal(createUi().draftFor(`${f.cell.id}:new`), 'Next thought');
});

test('sending a thread reply stays in that thread and clears only its saved draft', (t) => {
  const f = fixture(t);
  const thread = { id: thr, title: 'Topic', beadId: null, beads: [], count: 0, retained: 0 };
  f.cell.threads = [thread];
  f.ui.setAllTopics(f.cell.id, true);
  f.ui.setDraftFor(`${f.cell.id}:new`, 'Unsent topic');
  f.ui.openThreadFor(f.cell.id, thr, thread);
  const out = f.draw();
  assert.equal(f.send(out).threadId, thr);
  f.replies.at(-1).onReply({ ok: true, threadId: thr });
  assert.equal(f.ui.openThread(f.cell.id), thr);
  assert.equal(f.draw().focusKey, out.focusKey);
  assert.equal(f.draw().textarea.value, '');
  const reloaded = createUi();
  assert.equal(reloaded.draftFor(`${f.cell.id}:${thr}`), '');
  assert.equal(reloaded.draftFor(`${f.cell.id}:new`), 'Unsent topic');
});

test('an explicit About pin or Make hive-wide overrides the selection until sent', (t) => {
  const f = fixture(t);
  f.ui.setTopicAbout(f.cell.id, 'hive-one');
  f.ui.selectBead('hive-two'); let out = f.draw();
  assert.equal(f.send(out).newThread.beadId, 'hive-one');
  const clear = descendants(out.composer).find((el) => el.tagName === 'button' && el.textContent === 'Make hive-wide'); clear.fire('click');
  assert.equal(f.send(f.draw()).newThread.beadId, null);
  const key = `${f.cell.id}:new`; f.ui.setDraftFor(key, 'Saved'); f.ui.clearDraftIf(key, f.ui.draftRev(key));
  assert.equal(f.send(f.draw()).newThread.beadId, 'hive-two');
});

test('after Make hive-wide, About the selected bead re-attaches it', (t) => {
  const f = fixture(t);
  f.ui.setTopicAbout(f.cell.id, '');
  const out = f.draw();
  assert.ok(out.composer.textContent.includes('Hive-wide'));
  const back = descendants(out.composer).find((el) => el.tagName === 'button' && el.textContent === 'About "One"');
  assert.ok(back); back.fire('click');
  assert.equal(f.send(f.draw()).newThread.beadId, 'hive-one');
});

test('legacy automatic context is ignored while explicit saved topic context survives', (t) => {
  const automatic = fixture(t, { 'draft:cell_test:new': { text: 'Keep this text', about: 'hive-two', aboutAuto: true } });
  const out = automatic.draw(); assert.equal(out.textarea.value, 'Keep this text');
  assert.equal(automatic.send(out).newThread.beadId, 'hive-one');
  const explicit = fixture(t, { 'draft:cell_test:new': { text: 'Explicit draft', about: 'hive-one', aboutAuto: false } });
  assert.equal(explicit.send(explicit.draw()).newThread.beadId, 'hive-one');
});

function replyFixture(t) {
  const f = fixture(t);
  const thread = { id: 'thr_123456789abc', title: 'Topic', beadId: null, beads: [], count: 0, retained: 0 };
  f.cell.threads = [thread]; f.ui.setAllTopics(f.cell.id, true); f.ui.openThreadFor(f.cell.id, thread.id, thread);
  return { f, key: `${f.cell.id}:${thread.id}` };
}
test('a reply has no subject checkbox and never carries the map-selected bead', (t) => {
  const { f } = replyFixture(t);
  let out = f.draw();
  assert.equal(descendants(out.composer).find((el) => el.attributes.type === 'checkbox'), undefined);
  assert.ok(!out.composer.textContent.includes('About "One"'));
  assert.ok(!out.composer.textContent.includes('Select a cell to attach it'));
  assert.equal(f.send(out).beadId, undefined);
  f.ui.selectBead('hive-two'); out = f.draw();
  assert.equal(f.send(out).beadId, undefined);
});

test('a hive-wide stream message never carries the map-selected bead', (t) => {
  const f = fixture(t);
  f.cell.threads = undefined;
  const out = f.draw();
  assert.equal(descendants(out.composer).find((el) => el.attributes.type === 'checkbox'), undefined);
  assert.equal(f.ui.selectedBeadId(), 'hive-one');
  const sent = f.send(out);
  assert.equal(sent.threadId, undefined);
  assert.equal(sent.beadId, undefined);
});

test('a new topic anchors the thread and the message to the selected bead through redraws and composer clicks', (t) => {
  const f = fixture(t);
  let out = f.draw();
  out.composer.fire('click'); out.textarea.focus();
  out = f.draw(); f.draw();
  const sent = f.send(out);
  assert.equal(sent.beadId, 'hive-one');
  assert.equal(sent.newThread.beadId, 'hive-one');
});

test('a new topic made hive-wide sends no bead on the message or the topic', (t) => {
  const f = fixture(t);
  f.ui.setTopicAbout(f.cell.id, '');
  const sent = f.send(f.draw());
  assert.equal(sent.beadId, null);
  assert.equal(sent.newThread.beadId, null);
});

const thr = 'thr_123456789abc';
const READ = { kind: 'read' };
const queen = (id, at, state = null, rev = state ? 1 : 0) => ({ id, author: 'session', text: id, at, threadId: thr, n: at, ack: { required: true, state, rev } });
function topicFixture(t, waiting, saved = { 'read:cell_test': { baseline: 0, threads: {} } }) {
  const f = fixture(t, saved);
  const m = (id, at) => queen(id, at, waiting.includes(id) ? null : READ);
  f.cell.threads = [{ id: thr, title: 'Topic', beadId: null, beads: [], count: 4, retained: 4, lastAt: 40, windowFrom: 'm1' }];
  f.cell.messages = [m('m1', 10), { id: 'h1', author: 'human', text: 'mine', at: 20, threadId: thr, n: 20 }, m('m2', 30), m('m3', 40)];
  f.ui.setAllTopics(f.cell.id, true);
  openInboxRow(f);
  return f;
}

test('unread queen messages lose their tint after acknowledgement and regain it after undo', t => {
  const f = topicFixture(t, ['m2']);
  const unread = () => f.draw().list.querySelectorAll('.is-unread').map(el => el.dataset.id);
  assert.deepEqual(unread(), ['m2']);
  f.ui.noteAck(f.cell.id, 'm2', { required: true, state: READ, rev: 1 });
  assert.deepEqual(unread(), []);
  f.ui.noteAck(f.cell.id, 'm2', { required: true, state: null, rev: 2 });
  assert.deepEqual(unread(), ['m2']);
  f.cell.messages.push({ ...queen('worker', 50), ack: null });
  assert.deepEqual(unread(), ['m2'], 'worker and human messages do not get unread tint');
});

test('a topic opens at its earliest message awaiting acknowledgement, held here or named by the server', () => {
  const ackOf = (m) => m.ack;
  const msgs = [queen('m1', 10, READ), { id: 'h1', author: 'human', at: 20, n: 20 }, queen('m2', 30), queen('m3', 40)];
  assert.equal(earliestWaiting({}, msgs, ackOf)?.id, 'm2');
  assert.equal(earliestWaiting({ waitingFrom: { id: 'm0', n: 5, rev: 0 } }, msgs, ackOf)?.id, 'm0');
  assert.deepEqual(earliestWaiting({ waitingFrom: { id: 'm2', n: 30, rev: 0 } }, msgs, (m) => (m.id === 'm2' ? { required: true, state: READ, rev: 1 } : m.ack)), { after: 30 });
  assert.deepEqual(earliestWaiting({ waitingFrom: { id: 'm0', n: 5, rev: 0 } }, msgs, (m) => (m.id === 'm0' ? { required: true, state: READ, rev: 1 } : m.ack)), { after: 5 });
  assert.equal(earliestWaiting({ waitingFrom: { id: 'm9', n: 35, rev: 0 } }, msgs, (m) => (m.id === 'm9' ? { required: true, state: READ, rev: 1 } : m.ack))?.id, 'm2');
  assert.equal(earliestWaiting({}, [queen('m1', 10, READ)], ackOf), null);
});

test('opening a topic from the list marks the list to start at the earliest waiting message, or the newest when nothing waits', (t) => {
  assert.equal(topicFixture(t, ['m2', 'm3']).draw().list.dataset.startAt, 'm2');
  assert.equal(topicFixture(t, []).draw().list.dataset.startAt, '');
  const f = topicFixture(t, ['m2']);
  f.ui.followMessages(`${f.cell.id}:${thr}`);
  assert.equal('startAt' in f.draw().list.dataset, false);
});

for (const inbox of [false, true]) test(`opening from ${inbox ? 'Inbox' : 'Topics'} sets the unread target before navigation renders`, t => {
  const f = topicFixture(t, ['m2', 'm3']);
  laidOut(t, f.draw());
  f.ui.closeThread(f.cell.id);
  if (inbox) {
    f.cell.inbox = { human: { count: 2, ids: ['m2', 'm3'], rev: 1 }, queen: { count: 0, ids: [], rev: 1 } };
    f.ui.setInboxView(f.cell.id, 'human');
  }
  const method = inbox ? 'openDeepLink' : 'openThreadFor';
  const open = f.ui[method];
  let navigated;
  f.ui[method] = (...args) => { open.apply(f.ui, args); navigated = f.draw(); };
  openInboxRow(f);
  if (inbox) assert.equal(f.draw().list.dataset.startAt, 'm2');
  else assert.equal(navigated.list.dataset.startAt, 'm2');
});

test('a topic-only deep link opens at its first waiting message', t => {
  const f = topicFixture(t, ['m2', 'm3']);
  laidOut(t, f.draw());
  f.ui.closeThread(f.cell.id);
  f.ui.openDeepLink({ cellId: f.cell.id, thread: f.cell.threads[0], messages: f.cell.messages, more: false, anchorN: 41 }, f.hive.metaEpoch);
  assert.equal(f.draw().list.dataset.startAt, 'm2');
});

for (const inbox of [false, true]) test(`an unprojected ${inbox ? 'queen Inbox' : 'read'} topic loads history even when synchronous restoration consumes its start`, t => {
  const f = fixture(t);
  const topic = { id: thr, title: 'Older topic', beads: [], count: 4, retained: 4, lastAt: 40 };
  f.ui.setAllTopics(f.cell.id, true);
  if (inbox) {
    f.cell.inbox = { human: { count: 0, ids: [], rev: 1 }, queen: { count: 51, ids: [], rev: 1, more: true } };
    f.ui.setInboxView(f.cell.id, 'queen');
    const message = { id: 'h1', author: 'human', text: 'Waiting for an answer', threadId: thr, n: 40, at: 40, response: { required: true, answers: [] } };
    f.ui.addInboxPage(f.cell.id, 'queen', f.hive.metaEpoch, '1', { ids: ['h1'], messages: [message], threads: [topic], more: false });
  } else f.ui.addOlderTopics(f.cell.id, f.hive.metaEpoch, [topic], false, null);
  const open = f.ui.openThreadFor;
  f.ui.openThreadFor = (...args) => { const token = open.apply(f.ui, args); laidOut(t, f.draw()); return token; };
  openInboxRow(f);
  assert.equal(f.sent.filter(x => x.type === 'hive-thread-history').length, 1);
  f.replies.at(-1).onReply({ ok: true, messages: range(1, 4), more: false, anchorN: 5 });
  assert.equal(f.draw().list.querySelectorAll('.hive-message').length, 4);
});

test('an explicit message link supersedes a pending unread target before late history arrives', t => {
  const f = gapTopic(t);
  const frame = { cellId: f.cell.id, thread: f.cell.threads[0], messages: range(61, 100), more: true, anchorN: 101 };
  f.ui.openDeepLink(frame, f.hive.metaEpoch);
  laidOut(t, f.draw());
  assert.equal(f.ui.startPending(`${f.cell.id}:${thr}`), true);
  const history = f.ask();
  f.ui.openDeepLink({ ...frame, messageId: 'q80' }, f.hive.metaEpoch);
  f.ui.linkedMessage(f.cell.id, thr).pending = false;
  history.onReply({ ok: true, messages: range(1, 60), more: false, anchorN: 61 });
  assert.equal('startAt' in f.draw().list.dataset, false);
});

for (const navigation of ['pane', 'bead', 'topic', 'inbox', 'cell']) test(`user ${navigation} navigation cancels pending unread positioning`, t => {
  const f = gapTopic(t);
  f.open();
  assert.equal(f.ui.startPending(`${f.cell.id}:${thr}`), true);
  if (navigation === 'pane') f.ui.setPane('details');
  if (navigation === 'bead') f.ui.selectBead('hive-two');
  if (navigation === 'topic') f.ui.closeThread(f.cell.id);
  if (navigation === 'inbox') f.ui.setInboxView(f.cell.id, 'human');
  if (navigation === 'cell') f.ui.closeCell();
  assert.equal(f.ui.startPending(`${f.cell.id}:${thr}`), false);
});

test('R5: a message undone elsewhere is where the topic opens, whatever this browser has viewed', (t) => {
  const f = topicFixture(t, [], { 'read:cell_test': { baseline: 0, threads: { [thr]: 40 } } });
  f.ui.closeThread(f.cell.id);
  f.cell.messages[0] = { ...f.cell.messages[0], ack: { required: true, state: null, rev: 2 } };
  openInboxRow(f);
  assert.equal(f.draw().list.dataset.startAt, 'm1');
});

test('R5: a browser that has viewed nothing opens a topic at the first waiting message, not the oldest unviewed one', (t) => {
  const f = topicFixture(t, ['m3'], {});
  assert.equal(f.draw().list.dataset.startAt, 'm3');
});

test('R5: undo here lowers where the topic next opens', (t) => {
  const f = topicFixture(t, ['m3']);
  f.ui.closeThread(f.cell.id);
  f.ui.noteAck(f.cell.id, 'm1', { required: true, state: null, rev: 2 });
  openInboxRow(f);
  assert.equal(f.draw().list.dataset.startAt, 'm1');
});

function inboxFixture(t) {
  const f = fixture(t);
  f.cell.threads = [{ id: thr, title: 'Topic', beadId: null, beads: [], count: 2, retained: 2, lastAt: 20, windowFrom: 'm1' }];
  f.cell.messages = [queen('m1', 10), queen('m2', 20)];
  f.cell.inbox = { human: { count: 2, ids: ['m1', 'm2'], rev: 1 }, queen: { count: 0, ids: [], rev: 1 } };
  f.ui.setAllTopics(f.cell.id, true);
  f.ui.setInboxView(f.cell.id, 'human');
  f.shown = () => descendants(f.draw().list).filter((el) => el.dataset.id).map((el) => el.dataset.id);
  return f;
}

function busyInbox(t) {
  const f = fixture(t);
  const other = 'thr_other0000000';
  const mine = (id, at, threadId = thr) => ({ id, author: 'human', text: id, at, threadId, n: at, response: { required: true, answers: [] } });
  f.cell.threads = [
    { id: thr, title: 'Topic', beadId: null, beads: [], count: 6, retained: 6, lastAt: 60, windowFrom: 'm1', waitingFrom: { id: 'm1', n: 10, rev: 0 } },
    { id: other, title: 'Other', beadId: null, beads: [], count: 1, retained: 1, lastAt: 70, windowFrom: 'm4', waitingFrom: { id: 'm4', n: 70, rev: 0 } },
  ];
  f.cell.messages = [queen('m1', 10), mine('h1', 20), queen('m2', 30), mine('h2', 40), queen('m3', 50), { ...queen('m4', 70), threadId: other }];
  f.cell.inbox = { human: { count: 4, ids: ['m1', 'm2', 'm3', 'm4'], rev: 1 }, queen: { count: 2, ids: ['h1', 'h2'], rev: 1 } };
  f.ui.setAllTopics(f.cell.id, true);
  f.rows = (kind) => {
    f.ui.setInboxView(f.cell.id, kind);
    return f.draw().list.children.filter((li) => li.dataset?.id).map((li) => ({ id: li.dataset.id, title: li.querySelector('.hive-topic-title').textContent, waiting: li.querySelector('.hive-unread')?.textContent || null }));
  };
  return f;
}

test('the Inbox lists a topic with several waiting messages once, with how many wait and the newest of them', (t) => {
  const f = busyInbox(t);
  assert.deepEqual(f.rows('human'), [{ id: 'm3', title: 'Topic', waiting: '3' }, { id: 'm4', title: 'Other', waiting: '1' }]);
  assert.deepEqual(f.rows('queen'), [{ id: 'h2', title: 'Topic', waiting: '2' }]);
});

function sameTopic(t, msgs, awaiting = null) {
  const f = fixture(t);
  f.cell.threads = [{ id: thr, title: 'Topic', beadId: null, beads: [], count: msgs.length, retained: msgs.length, lastAt: 100, windowFrom: msgs[0].id, waitingFrom: null, ...(awaiting ? { awaiting } : {}) }];
  f.cell.messages = msgs;
  f.ui.setAllTopics(f.cell.id, true);
  f.ui.setInboxView(f.cell.id, 'human');
  f.row = () => f.draw().list.children.find((li) => li.dataset?.id);
  return f;
}
const at = (id, n, when) => ({ ...queen(id, when), n });

test('V1: a topic\'s row is its newest message by topic order, whatever the timestamps or ids say', (t) => {
  for (const [first, second] of [[100, 100], [200, 100]]) {
    const f = sameTopic(t, [at('msg_ffffffffffff', 1, first), at('msg_000000000000', 2, second)]);
    f.cell.inbox = { human: { count: 2, ids: ['msg_ffffffffffff', 'msg_000000000000'], rev: 1 }, queen: { count: 0, ids: [], rev: 1 } };
    assert.equal(f.row().dataset.id, 'msg_000000000000');
    assert.equal(f.row().querySelector('.hive-unread').textContent, '2');
  }
});

test('V2: a topic\'s row counts and shows the whole topic as the server does, not only the messages loaded', (t) => {
  const waiting = Array.from({ length: 100 }, (_, i) => queen(`q${i + 1}`, i + 1));
  const f = sameTopic(t, waiting, { human: { count: 100, newest: { id: 'q100', n: 100 } }, queen: null });
  f.cell.inbox = { human: { count: 100, ids: waiting.slice(0, 50).map((m) => m.id), rev: 1, more: true, after: { id: 'q50', at: 50 } }, queen: { count: 0, ids: [], rev: 1 } };
  assert.equal(f.row().dataset.id, 'q100');
  assert.equal(f.row().querySelector('.hive-unread').textContent, '100');
  assert.match(f.row().textContent, /q100/);
  f.ui.noteAck(f.cell.id, 'q10', { required: true, state: READ, rev: 1 });
  assert.equal(f.row().querySelector('.hive-unread').textContent, '99');
});


test('opening a topic\'s Inbox row starts at its earliest waiting message', (t) => {
  const f = busyInbox(t);
  f.ui.setInboxView(f.cell.id, 'human');
  openInboxRow(f, f.draw().list.children.find((li) => li.dataset?.id === 'm3').querySelector('.hive-topic-btn'));
  assert.equal(f.draw().list.dataset.startAt, 'm1');
});

test('reacting to a message advances the topic read mark to it and shows the earlier ones read', (t) => {
  const f = topicFixture(t, ['m1', 'm2', 'm3']);
  const react = descendants(f.draw().list).find((el) => el.tagName === 'button' && el.attributes['data-focus-key'] === 'ack:m2:approve');
  react.fire('click');
  assert.deepEqual(f.sent.at(-1), { type: 'hive-ack', cellId: f.cell.id, messageId: 'm2', rev: 0, kind: 'reaction', reaction: 'approve' });
  f.replies.at(-1).onReply({ ok: true, ack: { required: true, state: { kind: 'reaction', reaction: 'approve' }, rev: 1 }, marked: [{ messageId: 'm1', ack: { required: true, state: { kind: 'read' }, rev: 1 } }] });
  assert.equal(f.ui.readMarks(f.cell.id).threads[thr], 30);
  assert.equal(f.ui.ackOf(f.cell.id, f.cell.messages[0]).state.kind, 'read');
  assert.equal(f.ui.ackOf(f.cell.id, f.cell.messages[3]).state, null);
});

const q = (n) => ({ id: `q${n}`, author: 'session', text: `q${n}`, at: n, threadId: thr, n, ack: { required: true, state: n <= 50 ? READ : null, rev: n <= 50 ? 1 : 0 } });
const WAITING_51 = { id: 'q51', n: 51, rev: 0 };
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => q(a + i));

test('a topic with waiting messages in a gap before its window loads that gap before choosing where to start', (t) => {
  const f = fixture(t, { 'read:cell_test': { baseline: 0, threads: { [thr]: 50 } } });
  f.cell.threads = [{ id: thr, title: 'Topic', beadId: null, beads: [], count: 100, retained: 100, lastAt: 100, windowFrom: 'q61', waitingFrom: WAITING_51 }];
  f.cell.messages = [...range(1, 50), ...range(61, 100)];
  f.ui.setAllTopics(f.cell.id, true);
  openInboxRow(f);
  assert.equal('startAt' in f.draw().list.dataset, false);
  const asks = f.sent.filter((x) => x.type === 'hive-thread-history');
  assert.equal(asks.length, 1);
  assert.equal(asks[0].before, 'q61');
  f.draw();
  assert.equal(f.sent.filter((x) => x.type === 'hive-thread-history').length, 1);
  f.replies[f.sent.indexOf(asks[0])].onReply({ ok: true, threadId: thr, messages: range(1, 60), more: false, anchorN: 61 });
  assert.equal(f.draw().list.dataset.startAt, 'q51');
});

test('R8: when the server still names a message settled here, the gap after it loads and the topic opens at the next waiting one', (t) => {
  const f = fixture(t, { 'read:cell_test': { baseline: 0, threads: { [thr]: 50 } } });
  f.cell.threads = [{ id: thr, title: 'Topic', beadId: null, beads: [], count: 100, retained: 100, lastAt: 100, windowFrom: 'q61', waitingFrom: { id: 'q1', n: 1, rev: 0 } }];
  const stale = (m) => ({ ...m, ack: { required: true, state: null, rev: 0 } });
  f.cell.messages = [...range(1, 50).map(stale), ...range(61, 100)];
  for (let n = 1; n <= 50; n++) f.ui.noteAck(f.cell.id, `q${n}`, { required: true, state: READ, rev: 1 });
  f.ui.setAllTopics(f.cell.id, true);
  openInboxRow(f);
  assert.equal('startAt' in f.draw().list.dataset, false);
  const asks = f.sent.filter((x) => x.type === 'hive-thread-history');
  assert.equal(asks.length, 1);
  assert.equal(asks[0].before, 'q61');
  f.replies[f.sent.indexOf(asks[0])].onReply({ ok: true, threadId: thr, messages: range(1, 60), more: false, anchorN: 61 });
  assert.equal(f.draw().list.dataset.startAt, 'q51');
});

function staleHistory(t, waitingFrom, before = () => {}) {
  const f = fixture(t);
  before(f);
  f.cell.threads = [{ id: thr, title: 'Topic', beadId: null, beads: [], count: 100, retained: 100, lastAt: 100, windowFrom: 'q61', waitingFrom }];
  f.cell.messages = range(61, 100);
  f.ui.addHistory(f.cell.id, thr, 'test', { messages: range(1, 60), more: false, anchorN: 61 }, null);
  f.ui.setAllTopics(f.cell.id, true);
  openInboxRow(f);
  return f;
}

test('R10: a newer server waitingFrom beats an older settled copy held here, where the topic opens and in its controls', (t) => {
  const f = staleHistory(t, { id: 'q1', n: 1, rev: 2 });
  const out = f.draw();
  assert.equal(out.list.dataset.startAt, 'q1');
  assert.ok(descendants(out.list).some((el) => el.attributes['data-focus-key'] === 'ack:q1:seen'));
});

test('R10: a settlement confirmed here beats an older server waitingFrom', (t) => {
  const f = staleHistory(t, { id: 'q1', n: 1, rev: 2 }, (g) => g.ui.noteAck(g.cell.id, 'q1', { required: true, state: READ, rev: 3 }));
  const out = f.draw();
  assert.equal(out.list.dataset.startAt, 'q51');
  assert.equal(descendants(out.list).find((el) => el.attributes['data-focus-key'] === 'ack:q1:seen').attributes['aria-pressed'], 'true');
});

// Lays a drawn topic list out as 100px rows in a 250px scrolling box and
// runs the client's scroll restoration and visibility tracking over it.
function laidOut(t, out) {
  const css = globalThis.CSS;
  globalThis.CSS = { escape: (x) => x };
  globalThis.document.visibilityState = 'visible';
  t.after(() => { globalThis.CSS = css; });
  const list = out.list;
  let top = 0;
  Object.assign(list.dataset, { scrollKey: out.scrollKey, scrollFollow: '' });
  Object.assign(list, { isConnected: true, clientWidth: 300, clientHeight: 250, scrollHeight: list.children.length * 100, getBoundingClientRect: () => ({ top: 0, bottom: 250 }) });
  Object.defineProperty(list, 'scrollTop', { configurable: true, get: () => top, set: (n) => { top = Math.max(0, Math.min(n, list.scrollHeight - list.clientHeight)); } });
  const nodes = new Map();
  list.children.forEach((item, i) => {
    if (!(item instanceof Element)) return;
    item.getBoundingClientRect = () => ({ top: i * 100 - top, bottom: (i + 1) * 100 - top });
    if (item.dataset.id) nodes.set(item.dataset.id, item);
  });
  list.querySelector = (sel) => nodes.get(sel.match(/data-id="([^"]+)"/)?.[1]) || null;
  restoreScroll({ querySelectorAll: () => [list] });
  return { list, top: () => top, atTop: (id) => nodes.get(id)?.getBoundingClientRect().top === 0 };
}

function gapTopic(t) {
  const f = fixture(t, { 'read:cell_test': { baseline: 0, threads: { [thr]: 50 } } });
  f.cell.threads = [{ id: thr, title: 'Topic', beadId: null, beads: [], count: 100, retained: 100, lastAt: 100, windowFrom: 'q61', waitingFrom: WAITING_51 }];
  f.cell.messages = [...range(1, 50), ...range(61, 100)];
  f.ui.setAllTopics(f.cell.id, true);
  f.open = () => { openInboxRow(f); return f.draw(); };
  f.ask = () => f.replies[f.sent.findLastIndex((x) => x.type === 'hive-thread-history')];
  f.mark = () => f.ui.readMarks(f.cell.id).threads[thr];
  return f;
}

test('while the gap before an opened topic loads, the list neither follows the newest message nor reads it', (t) => {
  const f = gapTopic(t);
  const view = laidOut(t, f.open());
  assert.equal(view.top(), 0);
  view.list.hiveShown();
  assert.equal(f.mark(), 50);
  assert.equal(f.ui.startPending(`${f.cell.id}:${thr}`), true);
});

test('once the gap loads, the topic opens at its earliest waiting message without reading the rest', (t) => {
  const f = gapTopic(t);
  laidOut(t, f.open());
  f.ask().onReply({ ok: true, threadId: thr, messages: range(1, 60), more: false, anchorN: 61 });
  const view = laidOut(t, f.draw());
  assert.equal(view.atTop('q51'), true);
  assert.equal(f.mark(), 50);
  assert.equal(f.ui.startPending(`${f.cell.id}:${thr}`), false);
  view.list.scrollTop = view.list.scrollHeight;
  view.list.hiveShown();
  assert.equal(f.mark(), 50);
});

test('when the gap cannot load, the topic opens at the top of its newest run with earlier messages still offered and nothing read', (t) => {
  const f = gapTopic(t);
  laidOut(t, f.open());
  f.ask().onReply({ ok: false, error: 'offline' });
  const out = f.draw();
  assert.equal(out.list.dataset.startAt, 'q61');
  assert.ok(out.list.querySelectorAll('button').some((b) => b.textContent === 'Load earlier'));
  const view = laidOut(t, out);
  assert.equal(view.atTop('q61'), true);
  assert.equal(f.mark(), 50);
  assert.equal(f.sent.filter((x) => x.type === 'hive-thread-history').length, 1);
});

test('leaving a topic before its gap loads and opening it again still starts at the earliest waiting message', (t) => {
  const f = gapTopic(t);
  laidOut(t, f.open());
  f.ui.closeThread(f.cell.id);
  laidOut(t, f.open());
  assert.equal(f.mark(), 50);
  assert.equal(f.ui.startPending(`${f.cell.id}:${thr}`), true);
  f.ask().onReply({ ok: true, threadId: thr, messages: range(1, 60), more: false, anchorN: 61 });
  assert.equal(laidOut(t, f.draw()).atTop('q51'), true);
});

test('a failure from an earlier opening of a topic does not change where a later opening starts', (t) => {
  const f = gapTopic(t);
  laidOut(t, f.open());
  const first = f.ask();
  f.ui.closeThread(f.cell.id);
  laidOut(t, f.open());
  const second = f.ask();
  assert.notEqual(first, second);
  first.onReply({ ok: false, error: 'offline' });
  assert.equal('startAt' in f.draw().list.dataset, false);
  second.onReply({ ok: true, threadId: thr, messages: range(1, 60), more: false, anchorN: 61 });
  assert.equal(laidOut(t, f.draw()).atTop('q51'), true);
  assert.equal(f.mark(), 50);
});

test('a later opening whose own request fails still falls back after an earlier opening\'s request succeeds', (t) => {
  const f = gapTopic(t);
  laidOut(t, f.open());
  const first = f.ask();
  f.ui.closeThread(f.cell.id);
  laidOut(t, f.open());
  const second = f.ask();
  first.onReply({ ok: true, threadId: thr, messages: range(55, 60), more: true, anchorN: 61 });
  second.onReply({ ok: false, error: 'offline' });
  const out = f.draw();
  assert.equal(out.list.dataset.startAt, 'q55');
  assert.equal(laidOut(t, out).atTop('q55'), true);
  assert.equal(f.ui.startPending(`${f.cell.id}:${thr}`), false);
  assert.equal(f.mark(), 50);
});

test('the start is found in the newest unbroken run, loading back page by page', () => {
  const waiting = q(51);
  assert.deepEqual(startTarget({ window: [], page: null, from: null, retained: 100, waiting }), { before: null });
  assert.equal(startTarget({ window: [], page: { messages: range(61, 100), more: true, anchorN: 101 }, from: null, retained: 100, waiting }).before.id, 'q61');
  assert.deepEqual(startTarget({ window: [], page: { messages: range(1, 100), more: false, anchorN: 101 }, from: null, retained: 100, waiting }), { id: 'q51' });
  assert.deepEqual(startTarget({ window: range(45, 100), page: null, from: q(45), retained: 100, waiting }), { id: 'q51' });
  assert.deepEqual(startTarget({ window: range(61, 100), page: { messages: range(10, 20), more: true, anchorN: 21 }, from: q(61), retained: 100, waiting }).before.id, 'q61');
  assert.deepEqual(startTarget({ window: range(55, 100), page: null, from: q(55), retained: 46, waiting }), { id: 'q55' });
  assert.deepEqual(startTarget({ window: range(1, 100), page: null, from: q(1), retained: 100, waiting: null }), { id: '' });
  assert.deepEqual(startTarget({ window: [], page: null, from: null, retained: 0, waiting }), { id: '' });
});

test('R8: a start only known to come after a settled message is the first waiting one after it in an unbroken run', () => {
  const waiting = { after: 1 };
  const waits = (m) => !m.ack.state;
  assert.equal(startTarget({ window: range(61, 100), page: null, from: q(61), retained: 100, waiting, waits }).before.id, 'q61');
  assert.deepEqual(startTarget({ window: range(61, 100), page: { messages: range(1, 60), more: false, anchorN: 61 }, from: q(61), retained: 100, waiting, waits }), { id: 'q51' });
  assert.deepEqual(startTarget({ window: range(1, 50), page: null, from: q(1), retained: 50, waiting, waits }), { id: '' });
});

test('topics and messages omit copy controls while resolving a link opens history without acknowledging', (t) => {
  const f = fixture(t);
  const thread = { id: 'thr_target', title: 'An older topic', beadId: 'hive-two', beads: ['hive-two'], count: 1, retained: 1 };
  const m = { id: 'msg_target', threadId: thread.id, author: 'session', sessionId: 'queen', text: 'Target', n: 1, at: 100, ack: { required: true, rev: 0, state: null } };
  f.cell.threads = [thread];
  f.ui.setAllTopics(f.cell.id, true);
  const topics = f.draw();
  assert.equal(topics.list.querySelector('a'), null);
  f.ui.setPane('details'); f.ui.setInboxView(f.cell.id, 'human');
  const marks = JSON.stringify(f.ui.readMarks(f.cell.id));
  f.ui.openDeepLink({ cellId: f.cell.id, thread, messageId: m.id, messages: [m], more: false, anchorN: 2 }, f.hive.metaEpoch);
  assert.equal(f.ui.cellId(), f.cell.id);
  assert.equal(f.ui.openThread(f.cell.id), thread.id);
  assert.equal(f.ui.pane(), 'conversation');
  assert.equal(f.ui.inboxView(f.cell.id), null);
  assert.equal(f.ui.historyFor(f.cell.id, thread.id, f.hive.metaEpoch).messages[0].id, m.id);
  const out = f.draw();
  assert.equal(out.list.querySelector('a'), null);
  assert.equal(out.head.querySelector('a'), null);
  assert.ok(out.list.querySelector('.is-link-target'));
  out.list.hiveShown();
  assert.equal(JSON.stringify(f.ui.readMarks(f.cell.id)), marks);
  assert.equal(f.sent.length, 0);
  f.ui.openDeepLink({ cellId: f.cell.id, notice: 'Missing message' }, f.hive.metaEpoch);
  assert.equal(f.ui.openThread(f.cell.id), null);
  assert.equal(f.ui.linkedMessage(f.cell.id, thread.id), null);
  f.ui.openDeepLink({ cellId: null }, f.hive.metaEpoch);
  assert.equal(f.ui.cellId(), null);
});

test('a link to an older message opens it while the hive\'s full conversation is still loading', (t) => {
  const f = fixture(t);
  const thread = { id: 'thr_target', title: 'An older topic', count: 30, retained: 30 };
  const old = { id: 'msg_old', threadId: thread.id, author: 'session', sessionId: 'queen', text: 'Older', n: 3, at: 3, ack: { required: true, rev: 0, state: { kind: 'read' } } };
  const latest = { id: 'msg_new', threadId: thread.id, author: 'session', sessionId: 'queen', text: 'Newest', n: 30, at: 30, ack: { required: true, rev: 0, state: null } };
  f.cell.threads = [thread];
  f.cell.messages = [latest];
  f.cell.detailLoading = true;
  f.ui.openDeepLink({ cellId: f.cell.id, thread, messageId: old.id, messages: [old], more: true, anchorN: 4 }, f.hive.metaEpoch);
  let out = f.draw();
  assert.equal(out.list.querySelector('.is-link-target')?.dataset.id, old.id);
  f.cell.messages = [old, latest];
  delete f.cell.detailLoading;
  out = f.draw();
  assert.equal(out.list.querySelector('.is-link-target')?.dataset.id, old.id);
  assert.deepEqual(out.list.querySelectorAll('.hive-message').map(m => m.dataset.id), [old.id, latest.id]);
});

test('delayed link replies and timeouts preserve navigation made after the lookup started', (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  const link = '#view=ext:hive:overview&cell=cell_test&topic=thr_old&message=msg_old';
  for (const navigation of ['outside', 'board', 'cell', 'topic', 'close-topic', 'inbox', 'pane']) {
    for (const ok of [true, false]) {
      const f = fixture(t);
      const listeners = [];
      const win = {
        location: { hash: link },
        history: { replaceState(_state, _title, hash) { win.location.hash = hash; } },
        addEventListener(type, fn) { listeners.push({ type, fn }); },
        removeEventListener(type, fn) { const at = listeners.findIndex(x => x.type === type && x.fn === fn); if (at >= 0) listeners.splice(at, 1); },
        navigate(hash) { win.location.hash = hash; for (const x of [...listeners]) if (x.type === 'hashchange') x.fn(); },
      };
      globalThis.window = win;
      const sent = [];
      let reply;
      client.register({ api: { storage: f.storage, state: () => ({ hive: f.hive }), act: (type, args) => { sent.push({ type, ...args }); return new Promise(() => {}); } }, register() {}, onMessage(fn) { reply = fn; } });
      resolveLink({ cells: { cell_test: f.cell } });
      assert.equal(sent.length, 1);
      if (navigation === 'outside') {
        win.navigate('#view=search');
        win.navigate('#view=ext:hive:overview');
      } else if (navigation === 'board') win.history.replaceState(null, '', '');
      else if (navigation === 'cell') f.ui.openCell('cell_new');
      else if (navigation === 'topic') f.ui.openThreadFor(f.cell.id, 'thr_new');
      else if (navigation === 'close-topic') f.ui.closeThread(f.cell.id);
      else if (navigation === 'inbox') f.ui.setInboxView(f.cell.id, 'human');
      else f.ui.setPane('details');
      const selection = { cell: f.ui.cellId(), thread: f.ui.openThread(f.cell.id), pane: f.ui.pane(), inbox: f.ui.inboxView(f.cell.id) };
      const hash = win.location.hash;
      reply({ op: 'hive-deep-link', requestId: sent[0].requestId, ok, cellId: f.cell.id, thread: { id: 'thr_old' }, messageId: 'msg_old', messages: [], anchorN: 1 });
      assert.deepEqual({ cell: f.ui.cellId(), thread: f.ui.openThread(f.cell.id), pane: f.ui.pane(), inbox: f.ui.inboxView(f.cell.id) }, selection, `${navigation}, ok=${ok}`);
      assert.equal(win.location.hash, hash);
      assert.equal(f.ui.linkedMessage(f.cell.id, 'thr_old'), null);
      resolveLink({ cells: { cell_test: f.cell } });
      assert.equal(sent.length, 1);
    }
  }
});

test('reload URLs restore the topic, bead and tab without a new message highlight or read write', t => {
  const f = fixture(t);
  const previousWindow = globalThis.window;
  const previousStorage = globalThis.sessionStorage;
  t.after(() => { globalThis.window = previousWindow; globalThis.sessionStorage = previousStorage; });
  const values = new Map();
  globalThis.sessionStorage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  globalThis.window = { location: { hash: '#view=ext:hive:overview' }, history: { replaceState(_state, _title, hash) { window.location.hash = hash; } } };
  const thread = { id: 'thr_restore', title: 'Restore me', count: 1, retained: 1, beads: [] };
  f.cell.threads = [thread];
  f.ui.openCell(f.cell.id);
  f.ui.openThreadFor(f.cell.id, thread.id, thread);
  f.ui.selectBead('hive-two');
  f.ui.setPane('details');
  const target = parseHiveLink(window.location.hash);
  assert.equal(target.threadId, thread.id);
  assert.equal(target.beadId, 'hive-two');
  assert.equal(target.pane, 'details');
  const restored = createUi();
  const marks = JSON.stringify(restored.readMarks(f.cell.id));
  restored.openDeepLink({ ...target, thread, messageId: 'msg_anchor', messages: [], anchorN: 2 }, f.hive.metaEpoch, { restore: true });
  assert.equal(restored.cellId(), f.cell.id);
  assert.equal(restored.openThread(f.cell.id), thread.id);
  assert.equal(restored.selectedBeadId(), 'hive-two');
  assert.equal(restored.pane(), 'details');
  assert.equal(restored.linkedMessage(f.cell.id, thread.id), null);
  assert.equal(JSON.stringify(restored.readMarks(f.cell.id)), marks);
  assert.equal(f.sent.length, 0);
});

test('reload lookup requests the saved older scroll anchor so it can be restored outside the recent window', t => {
  const f = fixture(t);
  const previousWindow = globalThis.window;
  const previousStorage = globalThis.sessionStorage;
  t.after(() => { globalThis.window = previousWindow; globalThis.sessionStorage = previousStorage; });
  const hash = '#view=ext:hive:overview&cell=cell_test&topic=thr_old&message=msg_original';
  const values = new Map([['hive:view:scroll', JSON.stringify({ hash, scroll: [['messages:cell_test:thr_old', { left: 0, top: 400, anchor: { id: 'msg_old', offset: -10 } }]], follow: [['messages:cell_test:thr_old', false]] })]]);
  globalThis.sessionStorage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  globalThis.window = { location: { hash }, history: { replaceState(_state, _title, hash) { window.location.hash = hash; } }, addEventListener() {}, removeEventListener() {} };
  const sent = [];
  let reply;
  client.register({ api: { storage: f.storage, state: () => ({ hive: f.hive }), act: (type, args) => { sent.push({ type, ...args }); return new Promise(() => {}); } }, register() {}, onMessage(fn) { reply = fn; } });
  resolveLink({ cells: { cell_test: f.cell } });
  assert.equal(sent[0].messageId, 'msg_old');
  assert.equal(sent[0].restore, true);
  f.ui.openCell('cell_new');
  reply({ op: 'hive-deep-link', requestId: sent[0].requestId, ok: false });
  assert.equal(f.ui.cellId(), 'cell_new');
});

test('the actual delayed reply applies the newest of two queued deep links', t => {
  const f = fixture(t);
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  const listeners = [], queue = [];
  const win = {
    location: { hash: '#view=search', replace(hash) { win.queue(hash); } },
    history: { replaceState(_state, _title, hash) { win.location.hash = hash; } },
    addEventListener(type, fn, capture) { listeners.push({ type, fn, capture }); },
    removeEventListener(type, fn) { const at = listeners.findIndex(x => x.type === type && x.fn === fn); if (at >= 0) listeners.splice(at, 1); },
    queue(hash) { const oldURL = `https://board.test/${win.location.hash}`; win.location.hash = hash; for (const x of [...listeners].filter(x => x.type === 'popstate')) x.fn({}); queue.push({ oldURL, newURL: `https://board.test/${hash}`, stopped: false, stopImmediatePropagation() { this.stopped = true; } }); },
    flush() {
      while (queue.length) {
        const event = queue.shift();
        for (const x of [...listeners].filter(x => x.type === 'hashchange')) {
          x.fn(event);
          if (event.stopped) break;
        }
      }
    },
  };
  globalThis.window = win;
  const sent = [];
  let reply, view;
  client.register({ api: { storage: f.storage, state: () => ({ hive }), act: (type, args) => { sent.push({ type, ...args }); return new Promise(() => {}); } }, register(type, entry) { if (type === 'view') view = entry; }, onMessage(fn) { reply = fn; } });
  const hive = { cells: { cell_new: { ...f.cell, id: 'cell_new' } }, metaEpoch: f.hive.metaEpoch };
  view.update(null, null, { hive });
  win.queue('#view=ext:hive:overview&cell=cell_old&topic=thr_old&message=msg_old');
  const newest = '#view=ext:hive:overview&cell=cell_new&topic=thr_new&message=msg_new';
  win.queue(newest);
  win.flush();
  resolveLink(hive);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].messageId, 'msg_new');
  reply({ op: 'hive-deep-link', requestId: sent[0].requestId, ok: true, cellId: 'cell_new', thread: { id: 'thr_new' }, messageId: 'msg_new', messages: [], anchorN: 1 });
  assert.equal(f.ui.cellId(), 'cell_new');
  assert.equal(win.location.hash, newest);
  assert.equal(f.ui.linkedMessage('cell_new', 'thr_new').messageId, 'msg_new');
});

test('restored visible messages auto-read after positioning settles without user interaction', t => {
  const f = autoReadFixture(t, [{ top: 10, bottom: 80 }]);
  assert.equal(f.sent.length, 0);
  f.settle();
  assert.deepEqual(f.sent.map(x => x.type), ['hive-auto-read']);
  assert.deepEqual(f.sent[0].messages, [{ messageId: 'auto_0', rev: 0 }]);
});

test('a reload restore of a topic waiting on the human reads and settles nothing, and thread acknowledgement still works after it', t => {
  const f = fixture(t);
  const previousCSS = globalThis.CSS;
  t.after(() => { globalThis.CSS = previousCSS; });
  globalThis.CSS = { escape: value => value };
  document.visibilityState = 'visible';
  f.storage.set('read:cell_test', JSON.stringify({ baseline: 0, threads: {} }));
  const thread = { id: thr, title: 'Topic', beadId: null, beads: [], count: 2, retained: 2, lastAt: 20, windowFrom: 'm1', waitingFrom: { id: 'm1', n: 10, rev: 0 } };
  const msgs = [queen('m1', 10), queen('m2', 20)];
  f.cell.threads = [thread]; f.cell.messages = msgs;
  f.cell.inbox = { human: { count: 2, ids: ['m1', 'm2'], rev: 1 }, queen: { count: 0, ids: [], rev: 1 } };
  f.ui.openDeepLink({ cellId: f.cell.id, thread, messages: msgs, anchorN: 21 }, f.hive.metaEpoch, { restore: true });
  const out = f.draw();
  const item = out.list.children.find(el => el.dataset?.id === 'm2');
  Object.assign(out.list, { isConnected: true, clientWidth: 300, scrollHeight: 100, clientHeight: 100, scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 100 }), querySelector: () => item });
  item.getBoundingClientRect = () => ({ top: 10, bottom: 80 });
  const before = JSON.stringify(f.ui.readMarks(f.cell.id));
  out.list.hiveShown();
  out.list.fire('scroll');
  assert.equal(JSON.stringify(f.ui.readMarks(f.cell.id)), before);
  assert.equal(f.sent.length, 0);
  assert.equal(f.ui.ackOf(f.cell.id, msgs[0]).state, null);
  f.ui.closeThread(f.cell.id);
  f.ui.setInboxView(f.cell.id, 'human');
  const shown = () => descendants(f.draw().list).filter((el) => el.dataset.id).map((el) => el.dataset.id);
  assert.deepEqual(shown(), ['m2']);
  openInboxRow(f);
  descendants(f.draw().list).find((el) => el.attributes['data-focus-key'] === 'ack:m2:approve').fire('click');
  f.replies.at(-1).onReply({ ok: true, ack: { required: true, state: { kind: 'reaction', reaction: 'approve' }, rev: 1 }, marked: [{ messageId: 'm1', ack: { required: true, state: READ, rev: 1 } }], inboxRev: 2 });
  descendants(f.draw().list).find((el) => el.attributes['data-focus-key'] === 'ack:m2:approve').fire('click');
  assert.deepEqual(f.sent.at(-1), { type: 'hive-ack-undo', cellId: f.cell.id, messageId: 'm2', rev: 1 });
  f.replies.at(-1).onReply({ ok: true, ack: { required: true, state: null, rev: 2 }, inboxRev: 3 });
  f.ui.closeThread(f.cell.id);
  f.ui.setInboxView(f.cell.id, 'human');
  assert.deepEqual(shown(), ['m2']);
  assert.equal(f.ui.inboxView(f.cell.id), 'human');
});

test('a fresh message click after loading plain Hive honors its target instead of saved scroll', t => {
  const f = fixture(t);
  const previousWindow = globalThis.window;
  const previousStorage = globalThis.sessionStorage;
  t.after(() => { globalThis.window = previousWindow; globalThis.sessionStorage = previousStorage; });
  const hash = '#view=ext:hive:overview';
  const values = new Map([['hive:view:scroll', JSON.stringify({ hash, scroll: [['messages:cell_test:thr_old', { left: 0, top: 400, anchor: { id: 'msg_saved', offset: -10 } }]], follow: [['messages:cell_test:thr_old', false]] })]]);
  globalThis.sessionStorage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  const listeners = [];
  const win = {
    location: { hash }, history: { replaceState(_state, _title, hash) { win.location.hash = hash; } },
    addEventListener(type, fn) { if (type === 'hashchange') listeners.push(fn); },
    removeEventListener(type, fn) { const at = listeners.indexOf(fn); if (at >= 0) listeners.splice(at, 1); },
  };
  globalThis.window = win;
  const sent = [];
  let reply;
  client.register({ api: { storage: f.storage, state: () => ({ hive: f.hive }), act: (type, args) => { sent.push({ type, ...args }); return new Promise(() => {}); } }, register() {}, onMessage(fn) { reply = fn; } });
  win.location.hash = '#view=ext:hive:overview&cell=cell_test&topic=thr_old&message=msg_original';
  for (const fn of listeners) fn();
  resolveLink({ cells: { cell_test: f.cell } });
  f.ui.openCell('cell_new');
  reply({ op: 'hive-deep-link', requestId: sent[0].requestId, ok: false });
  assert.equal(sent[0].messageId, 'msg_original');
  assert.equal(sent[0].restore, false);
});

function autoReadFixture(t, rectangles = [{ top: 10, bottom: 80 }]) {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const before = { CSS: globalThis.CSS, getComputedStyle: globalThis.getComputedStyle, requestAnimationFrame: globalThis.requestAnimationFrame };
  t.after(() => Object.assign(globalThis, before));
  globalThis.CSS = { escape: value => value };
  globalThis.getComputedStyle = () => ({ overflowY: 'visible' });
  const frames = [];
  globalThis.requestAnimationFrame = callback => frames.push(callback);
  document.visibilityState = 'visible';
  document.hasFocus = () => true;
  const thread = { id: 'thr_auto', title: 'Auto-read', count: rectangles.length, retained: rectangles.length, beads: [] };
  f.cell.threads = [thread];
  f.cell.messages = rectangles.map((r, i) => ({ ...queen(`auto_${i}`, i + 1), threadId: thread.id }));
  f.ui.followMessages(`${f.cell.id}:${thread.id}`);
  f.ui.openDeepLink({ cellId: f.cell.id, thread, messages: f.cell.messages, anchorN: rectangles.length + 1 }, f.hive.metaEpoch, { restore: true });
  let out;
  const draw = () => {
    if (out) out.list.isConnected = false;
    out = f.draw();
    const list = out.list;
    Object.assign(list.dataset, { scrollKey: out.scrollKey, scrollFollow: '' });
    Object.assign(list, { isConnected: true, clientWidth: 300, clientHeight: 100, scrollHeight: 1000, scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 100 }) });
    const nodes = new Map();
    list.children.filter(e => e.dataset?.id).forEach((item, i) => {
      item.getBoundingClientRect = () => ({ width: 300, ...rectangles[i] });
      nodes.set(item.dataset.id, item);
    });
    const query = list.querySelector.bind(list);
    list.querySelector = selector => selector.includes('data-id=') ? nodes.get(selector.match(/data-id="([^"]+)"/)?.[1]) || null : query(selector);
    restoreScroll({ querySelectorAll: () => [list] });
    return out;
  };
  const paint = () => { for (let i = 0; i < 4; i++) for (const frame of frames.splice(0)) frame(); };
  const settle = () => { paint(); t.mock.timers.tick(150); };
  const sample = () => { out.list.hiveShown(); settle(); };
  draw();
  return { ...f, thread, rectangles, paint, draw: () => draw(), current: () => out, settle, sample };
}

test('auto-read combines both edges seen at different times for a tall message', t => {
  const f = autoReadFixture(t, [{ top: 10, bottom: 350 }]);
  f.settle();
  assert.equal(f.sent.length, 0);
  f.rectangles[0] = { top: -250, bottom: 90 };
  f.sample();
  assert.deepEqual(f.sent[0]?.messages, [{ messageId: 'auto_0', rev: 0 }]);
});

test('fractional scroll rounding at the viewport edge does not lose a tall message top', t => {
  const f = autoReadFixture(t, [{ top: -0.1, bottom: 350 }]);
  f.settle();
  f.rectangles[0] = { top: -250, bottom: 90 };
  f.sample();
  assert.deepEqual(f.sent[0]?.messages, [{ messageId: 'auto_0', rev: 0 }]);
});

test('a deep-linked later message cannot auto-read earlier unseen messages or a bottom without its top', t => {
  const f = autoReadFixture(t, [{ top: -500, bottom: -300 }, { top: -100, bottom: 80 }]);
  f.settle();
  assert.equal(f.sent.length, 0);
  f.rectangles[1] = { top: 10, bottom: 190 };
  f.sample();
  assert.deepEqual(f.sent[0]?.messages, [{ messageId: 'auto_1', rev: 0 }]);
});

test('auto-read coalesces scroll samples and visible messages into one request', t => {
  const f = autoReadFixture(t, [{ top: 5, bottom: 35 }, { top: 45, bottom: 85 }]);
  for (let i = 0; i < 20; i++) f.current().list.fire('scroll');
  f.settle();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].messages, [{ messageId: 'auto_0', rev: 0 }, { messageId: 'auto_1', rev: 0 }]);
  f.sample();
  assert.equal(f.sent.length, 1);
});

for (const guard of ['hidden document', 'unfocused document', 'hidden panel', 'disconnected panel', 'pending reveal', 'pending first unread']) test(`auto-read waits for ${guard}`, t => {
  const f = autoReadFixture(t);
  if (guard === 'hidden document') document.visibilityState = 'hidden';
  if (guard === 'unfocused document') document.hasFocus = () => false;
  if (guard === 'hidden panel') f.current().list.clientWidth = 0;
  if (guard === 'disconnected panel') f.current().list.isConnected = false;
  if (guard === 'pending reveal') f.ui.linkedMessage = () => ({ pending: true });
  if (guard === 'pending first unread') f.ui.openAtWaiting(`${f.cell.id}:${f.thread.id}`);
  f.settle();
  assert.equal(f.sent.length, 0);
});

test('a batch is discarded if focus is lost before it saves', t => {
  const f = autoReadFixture(t);
  f.paint();
  document.hasFocus = () => false;
  t.mock.timers.runAll();
  assert.equal(f.sent.length, 0);
  document.hasFocus = () => true;
  f.sample();
  assert.equal(f.sent.length, 1);
});

test('Undo stays unread through scrolling until the topic is reopened', t => {
  const f = autoReadFixture(t);
  f.settle();
  assert.equal(f.sent.length, 1);
  f.replies[0].onReply({ ok: true, acks: [{ messageId: 'auto_0', ack: { required: true, state: READ, rev: 1 } }] });
  f.ui.noteAck(f.cell.id, 'auto_0', { required: true, state: null, rev: 2 });
  f.draw(); f.settle();
  assert.equal(f.sent.length, 1);
  assert.equal(f.ui.ackOf(f.cell.id, f.cell.messages[0]).state, null);
  f.rectangles[0] = { top: -100, bottom: -10 }; f.sample();
  f.rectangles[0] = { top: 10, bottom: 80 }; f.sample();
  assert.equal(f.sent.length, 1);
  f.ui.closeThread(f.cell.id);
  f.ui.openThreadFor(f.cell.id, f.thread.id, f.thread);
  f.draw(); f.settle();
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[1].messages, [{ messageId: 'auto_0', rev: 2 }]);
});

test('Read toggles unread without auto-reading again after a conversation refresh', t => {
  const f = autoReadFixture(t);
  f.settle();
  f.replies[0].onReply({ ok: true, acks: [{ messageId: 'auto_0', ack: { required: true, state: READ, rev: 1 } }] });
  const out = f.draw();
  const read = out.list.querySelectorAll('button').find(b => b.attributes['aria-label'] === 'Read');
  read.fire('click');
  assert.deepEqual(f.sent[1], { type: 'hive-ack-undo', cellId: f.cell.id, messageId: 'auto_0', rev: 1 });
  f.replies[1].onReply({ ok: true, ack: { required: true, state: null, rev: 2 } });
  f.cell.conversationRevision = 'new-request-revision';
  f.draw(); f.settle();
  assert.equal(f.sent.length, 2);
  assert.equal(f.ui.ackOf(f.cell.id, f.cell.messages[0]).state, null);
  f.ui.openDeepLink({ cellId: f.cell.id, thread: f.thread, messages: f.cell.messages, anchorN: 2, conversationRevision: f.cell.conversationRevision }, f.hive.metaEpoch);
  f.draw(); f.settle();
  assert.deepEqual(f.sent[2]?.messages, [{ messageId: 'auto_0', rev: 2 }]);
});

test('selecting an unread message again makes it eligible for auto-read', t => {
  const f = autoReadFixture(t);
  f.settle();
  f.replies[0].onReply({ ok: true, acks: [{ messageId: 'auto_0', ack: { required: true, state: READ, rev: 1 } }] });
  f.ui.selectConversationMessage(f.cell.id, f.thread.id, 'auto_0');
  f.ui.noteAck(f.cell.id, 'auto_0', { required: true, state: null, rev: 2 });
  f.draw(); f.settle();
  assert.equal(f.sent.length, 1);
  f.current().list.children.find(el => el.dataset?.id === 'auto_0').fire('click');
  f.sample();
  assert.deepEqual(f.sent[1]?.messages, [{ messageId: 'auto_0', rev: 2 }]);
});

test('tabbing through reaction controls preserves unread until the message itself receives focus', t => {
  const f = autoReadFixture(t);
  f.settle();
  f.replies[0].onReply({ ok: true, acks: [{ messageId: 'auto_0', ack: { required: true, state: READ, rev: 1 } }] });
  f.draw().list.querySelectorAll('button').find(b => b.attributes['aria-label'] === 'Read').fire('click');
  f.replies[1].onReply({ ok: true, ack: { required: true, state: null, rev: 2 } });
  const out = f.draw();
  const item = out.list.children.find(el => el.dataset?.id === 'auto_0');
  for (const label of ['Read', 'Yes', 'No']) {
    item.querySelectorAll('button').find(b => b.attributes['aria-label'] === label).fire('focusin');
    f.sample();
    assert.equal(f.sent.length, 2, label);
    assert.equal(f.ui.ackOf(f.cell.id, f.cell.messages[0]).state, null);
  }
  item.fire('focusin');
  f.sample();
  assert.deepEqual(f.sent[2]?.messages, [{ messageId: 'auto_0', rev: 2 }]);
});

test('observed edges survive a graph redraw while the batch is pending', t => {
  const f = autoReadFixture(t, [{ top: 10, bottom: 300 }]);
  f.settle();
  f.draw(); f.settle();
  f.rectangles[0] = { top: -200, bottom: 90 }; f.sample();
  assert.equal(f.sent.length, 1);
});

test('messages without acknowledgement controls also wait for both focused edges', t => {
  const f = autoReadFixture(t, [{ top: 10, bottom: 300 }]);
  f.cell.messages[0].ack = null;
  f.storage.set('read:cell_test', JSON.stringify({ baseline: 0, threads: {} }));
  f.draw(); f.settle();
  assert.equal(f.ui.readMarks(f.cell.id).threads[f.thread.id], undefined);
  f.rectangles[0] = { top: -200, bottom: 90 }; f.sample();
  assert.equal(f.ui.readMarks(f.cell.id).messages?.auto_0, 1);
  assert.equal(f.sent.length, 0);
});

test('legacy local read marks cannot advance unfocused or when only a bottom was seen', t => {
  const f = autoReadFixture(t, [{ top: -100, bottom: 80 }]);
  f.cell.messages[0].ack = null;
  f.storage.set('read:cell_test', JSON.stringify({ baseline: 0, threads: {} }));
  f.draw();
  f.current().list.scrollHeight = 100;
  document.hasFocus = () => false;
  f.sample();
  assert.equal(f.ui.readMarks(f.cell.id).threads[f.thread.id], undefined);
  document.hasFocus = () => true;
  f.sample();
  assert.equal(f.ui.readMarks(f.cell.id).threads[f.thread.id], undefined);
});

test('worker updates have no unread badge even when earlier updates were not seen', t => {
  const f = autoReadFixture(t, [{ top: -500, bottom: -300 }, { top: 10, bottom: 80 }]);
  for (const m of f.cell.messages) m.ack = null;
  f.storage.set('read:cell_test', JSON.stringify({ baseline: 0, threads: {} }));
  f.draw(); f.settle();
  f.ui.closeThread(f.cell.id);
  assert.equal(f.draw().list.querySelector('.hive-unread'), null);
  assert.equal(f.ui.readMarks(f.cell.id).messages?.auto_0, undefined);
  assert.equal(f.ui.readMarks(f.cell.id).messages?.auto_1, 2);
});

test('a delayed auto-read reply cannot overwrite a newer reaction', t => {
  const f = autoReadFixture(t);
  f.settle();
  assert.equal(f.sent[0]?.type, 'hive-auto-read');
  f.ui.noteAck(f.cell.id, 'auto_0', { required: true, state: { kind: 'reaction', reaction: 'approve' }, rev: 2 });
  f.replies[0].onReply({ ok: true, acks: [{ messageId: 'auto_0', ack: { required: true, state: READ, rev: 1 } }] });
  assert.equal(f.ui.ackOf(f.cell.id, f.cell.messages[0]).state.kind, 'reaction');
});

test('the topic unread count keeps unseen messages and removes only confirmed auto-reads', t => {
  const f = autoReadFixture(t, [{ top: -500, bottom: -300 }, { top: 10, bottom: 80 }]);
  f.settle();
  f.replies[0].onReply({ ok: true, acks: [{ messageId: 'auto_1', ack: { required: true, state: READ, rev: 1 } }] });
  f.ui.closeThread(f.cell.id);
  assert.equal(f.draw().list.querySelector('.hive-unread')?.textContent, '1');
});

test('an unavailable deep-link reply clears the prior selection and preserves the overview route', t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  const win = {
    location: { hash: '#view=ext:hive:overview&cell=cell_missing' },
    history: { replaceState(_state, _title, hash) { win.location.hash = hash; } },
    addEventListener() {}, removeEventListener() {},
  };
  globalThis.window = win;
  const sent = [];
  let reply, view;
  client.register({ api: { storage: f.storage, state: () => ({ hive }), act: (type, args) => { sent.push({ type, ...args }); return new Promise(() => {}); } }, register(type, entry) { if (type === 'view') view = entry; }, onMessage(fn) { reply = fn; } });
  const hive = { cells: { cell_test: f.cell }, metaEpoch: f.hive.metaEpoch };
  view.update(null, null, { hive });
  resolveLink(hive);
  reply({ op: 'hive-deep-link', requestId: sent[0].requestId, ok: true, cellId: null, notice: 'That hive is unavailable. Showing all hives.' });
  assert.equal(f.ui.cellId(), null);
  assert.equal(win.location.hash, '#view=ext:hive:overview');
});

test('panel focus targets remain stable across cell rerenders', t => {
  const f = fixture(t);
  Object.assign(f.hive, { cells: { [f.cell.id]: f.cell }, operations: [], launches: [] });
  f.hive.beads[f.cell.rootBeadId] = { id: f.cell.rootBeadId, title: 'Root', status: 'open' };
  f.cell.bindings = [];
  f.ui.selectBead(null);
  const ctx = { hive: f.hive, graph: { sessions: [] }, ui: f.ui, api: {}, notices: [], busy: () => false, send() {}, notice() {} };
  for (let i = 0; i < 2; i++) {
    const { dock } = cellPanels(ctx, f.cell);
    for (const pane of ['conversation', 'details']) {
      const panel = dock.querySelector(`.hive-${pane}`);
      assert.equal(panel.dataset.focusKey, `panel:${pane}`);
      assert.equal(panel.attributes.tabindex, '-1');
    }
  }
});

test('Inbox rows have no reaction controls; threads keep exactly Read, Yes and No', (t) => {
  const f = inboxFixture(t);
  let out = f.draw();
  assert.equal(out.list.querySelector('.hive-ack'), null);
  assert.equal(out.toast, null);
  assert.equal(f.sent.length, 0);
  openInboxRow(f, out.list.querySelector('.hive-topic-btn'));
  out = f.draw();
  const controls = descendants(out.list);
  assert.ok(controls.find(el => el.attributes['data-focus-key'] === 'ack:m2:seen'));
  assert.equal(out.list.querySelectorAll('.hive-ack-glyph').length, 6);
  controls.find(el => el.attributes['data-focus-key'] === 'ack:m2:approve').fire('click');
  f.replies.at(-1).onReply({ ok: true, ack: { required: true, state: { kind: 'reaction', reaction: 'approve' }, rev: 1 }, marked: [] });
  assert.ok(descendants(f.draw().list).find(el => el.attributes['data-focus-key'] === 'ack:m2:approve'));
  f.ui.closeThread(f.cell.id);
  out = f.draw();
  assert.equal(out.list.querySelector('.hive-ack'), null);
  assert.equal(out.toast, null);
});

test('Inbox state exposes no obsolete Undo restore API', t => {
  const f = inboxFixture(t);
  assert.equal(f.ui.restoreToInbox, undefined);
  assert.equal(f.ui.restoredToInbox, undefined);
});

test('messages without controls omit the footer in disabled and snapshot hives', t => {
  for (const state of [{ enabled: false }, { enabled: true, snapshot: {} }]) {
    const f = fixture(t);
    Object.assign(f.cell, state);
    f.cell.threads = [{ id: thr, title: 'Topic', beads: [], count: 1, retained: 1 }];
    f.cell.messages = [{ id: 'human', threadId: thr, author: 'human', text: 'Saved message', at: 1 }];
    f.ui.setAllTopics(f.cell.id, true);
    f.ui.openThreadFor(f.cell.id, thr, f.cell.threads[0]);
    assert.equal(f.draw().list.querySelector('.hive-message-foot'), null);
  }
});

test('Inbox follows server membership after a thread acknowledgement and Undo', t => {
  const f = inboxFixture(t);
  openInboxRow(f);
  descendants(f.draw().list).find(el => el.attributes['data-focus-key'] === 'ack:m2:approve').fire('click');
  f.replies.at(-1).onReply({ ok: true, ack: { required: true, state: { kind: 'reaction', reaction: 'approve' }, rev: 1 }, marked: [{ messageId: 'm1', ack: { required: true, state: READ, rev: 1 } }] });
  descendants(f.draw().list).find(el => el.attributes['data-focus-key'] === 'ack:m2:approve').fire('click');
  f.replies.at(-1).onReply({ ok: true, ack: { required: true, state: null, rev: 2 } });
  f.ui.closeThread(f.cell.id);
  f.ui.setInboxView(f.cell.id, 'human');
  f.cell.inbox.human = { count: 0, ids: [], rev: 2 };
  assert.deepEqual(f.shown(), []);
  f.cell.inbox.human = { count: 1, ids: ['m2'], rev: 3 };
  assert.deepEqual(f.shown(), ['m2']);
  assert.equal(f.draw().list.querySelector('.hive-unread').textContent, '1');
});

for (const recovery of ['sample', 'reopen']) test(`failed auto-read is re-armed for a later ${recovery} without a retry loop`, t => {
  const f = autoReadFixture(t);
  f.settle();
  f.replies[0].onReply({ ok: false, error: 'Request timed out' });
  f.sample();
  assert.equal(f.sent.length, 1);
  t.mock.timers.tick(1000);
  assert.equal(f.sent.length, 1);
  if (recovery === 'reopen') {
    f.ui.closeThread(f.cell.id);
    f.ui.openThreadFor(f.cell.id, f.thread.id, f.thread);
    f.draw(); f.settle();
  } else f.sample();
  assert.deepEqual(f.sent[1]?.messages, [{ messageId: 'auto_0', rev: 0 }]);
});

for (const acknowledged of [true, false]) test(`a fully auto-read ${acknowledged ? 'queen' : 'worker'} topic has no unread badge with a real server summary`, async t => {
  const { threadSummary, threadIndex } = await import('../server/conversation.js');
  const f = autoReadFixture(t);
  if (!acknowledged) f.cell.messages[0].ack = null;
  f.storage.set('read:cell_test', JSON.stringify({ baseline: 0, threads: {} }));
  f.cell.threads = [threadSummary(f.thread, threadIndex(f.cell.messages).get(f.thread.id))];
  f.draw(); f.settle();
  if (acknowledged) f.replies[0].onReply({ ok: true, acks: [{ messageId: 'auto_0', ack: { required: true, state: READ, rev: 1 } }] });
  f.ui.closeThread(f.cell.id);
  assert.equal(f.draw().list.querySelector('.hive-unread'), null);
});

test('confirmed auto-read keeps direct reactions available without Undo', t => {
  const f = autoReadFixture(t);
  f.settle();
  f.replies[0].onReply({ ok: true, acks: [{ messageId: 'auto_0', ack: { required: true, state: { kind: 'read', automatic: true }, rev: 1 } }] });
  const button = descendants(f.draw().list).find(el => el.dataset.focusKey === 'ack:auto_0:approve');
  assert.ok(button, 'a read message retains its direct reaction control');
  button.fire('click');
  assert.deepEqual(f.sent[1], { type: 'hive-ack', cellId: f.cell.id, messageId: 'auto_0', rev: 1, kind: 'reaction', reaction: 'approve' });
});

test('a reaction clicked during auto-read stays confirmed when the older read reply arrives', t => {
  const f = autoReadFixture(t);
  f.settle();
  descendants(f.current().list).find(el => el.dataset.focusKey === 'ack:auto_0:approve').fire('click');
  assert.equal(f.sent[1].rev, 0);
  f.replies[1].onReply({ ok: true, ack: { required: true, state: { kind: 'reaction', reaction: 'approve' }, rev: 2 } });
  f.replies[0].onReply({ ok: true, acks: [{ messageId: 'auto_0', ack: { required: true, state: { kind: 'read', automatic: true }, rev: 1 } }] });
  assert.equal(f.ui.ackOf(f.cell.id, f.cell.messages[0]).state.kind, 'reaction');
});

test('an auto-read queen preview stays read when its message leaves the projected window', async t => {
  const { threadSummary, threadIndex } = await import('../server/conversation.js');
  const f = autoReadFixture(t);
  f.storage.set('read:cell_test', JSON.stringify({ baseline: 0, threads: {} }));
  f.settle();
  const ack = { required: true, state: { kind: 'read', automatic: true }, rev: 1 };
  f.replies[0].onReply({ ok: true, acks: [{ messageId: 'auto_0', ack }] });
  const serverMessages = [{ ...f.cell.messages[0], ack }];
  f.cell.threads = [threadSummary(f.thread, threadIndex(serverMessages).get(f.thread.id))];
  f.ui.closeThread(f.cell.id);
  f.cell.messages = [];
  assert.equal(f.draw().list.querySelector('.hive-unread'), null);
});

for (const state of [{ kind: 'read', automatic: true }, { kind: 'reaction', reaction: 'approve' }, { kind: 'reply', replyId: 'human_reply' }]) test(`a fresh UI has no unread badge for an unprojected ${state.kind} queen message`, async t => {
  const { threadSummary, threadIndex } = await import('../server/conversation.js');
  const f = fixture(t, { 'read:cell_test': { baseline: 0, threads: {} } });
  const message = queen('saved_queen', 100, state, 1);
  const topic = { id: thr, title: 'Saved topic', count: 1, lastAt: 100 };
  f.cell.threads = [threadSummary(topic, threadIndex([message]).get(thr))];
  f.ui.setAllTopics(f.cell.id, true);
  assert.equal(f.cell.messages.length, 0);
  assert.equal(f.ui.ackOf(f.cell.id, { id: message.id }), null, 'no acknowledgement is cached in the fresh UI');
  assert.equal(f.draw().list.querySelector('.hive-unread'), null);
});


test('topic relations include anchors, published beads and mentions only within this cell', async (t) => {
  const { relatedBeads } = await import('./conversation.js');
  const f = fixture(t);
  f.hive.beads['hive-root'] = { id: 'hive-root' };
  f.hive.beads['hive-one'].parentId = 'hive-root';
  f.hive.beads['hive-two'].parentId = 'hive-root';
  f.hive.beads['hive-other'] = { id: 'hive-other', parentId: 'elsewhere' };
  const topic = { beadId: 'hive-one', beads: ['hive-two'], references: ['hive-other', 'hive-two', 'hive-missing'] };
  assert.deepEqual([...relatedBeads(f.hive, f.cell, topic, [])], ['hive-one', 'hive-two']);
  assert.deepEqual([...relatedBeads(f.hive, f.cell, {}, [{ beadId: 'hive-one', text: 'See (hive-two), hive-other, hive-missing and nothive-root.' }])], ['hive-one', 'hive-two']);
});

test('topic projection retains references from messages outside the browser window', async () => {
  const { threadSummary, threadIndex } = await import('../server/conversation.js');
  const msgs = [{ id: 'old', threadId: 'topic', text: 'See hive-one and hive-two.', at: 1 }, { id: 'new', threadId: 'topic', text: 'Updated', at: 2 }];
  assert.deepEqual(threadSummary({ id: 'topic' }, threadIndex(msgs, { references: true }).get('topic')).references, ['hive-one', 'hive-two']);
});

test('message selection narrows relations and Escape or the topic header restores the union', (t) => {
  const f = fixture(t);
  f.hive.beads['hive-root'] = { id: 'hive-root' };
  for (const id of ['hive-one', 'hive-two']) f.hive.beads[id].parentId = 'hive-root';
  f.cell.threads = [{ id: 'topic', title: 'Work', beads: ['hive-one', 'hive-two'], retained: 2 }];
  f.cell.messages = [{ id: 'first', threadId: 'topic', author: 'human', text: 'hive-one', at: 1 }, { id: 'second', threadId: 'topic', author: 'human', text: 'hive-two', at: 2 }];
  f.ui.setAllTopics(f.cell.id, true);
  f.ui.openThreadFor(f.cell.id, 'topic');
  let out = f.draw();
  assert.deepEqual([...out.related.ids], ['hive-one', 'hive-two']);
  out.list.querySelector('.hive-message').fire('focusin');
  out = f.draw();
  assert.deepEqual([...out.related.ids], ['hive-one']);
  assert.match(out.list.querySelector('.hive-message').attributes.class, /is-conversation-selected/);
  out.list.querySelector('.hive-message').fire('keydown', { key: 'Escape' });
  out = f.draw();
  assert.deepEqual([...out.related.ids], ['hive-one', 'hive-two']);
  out.list.querySelectorAll('.hive-message')[1].fire('click');
  assert.deepEqual([...f.draw().related.ids], ['hive-two']);
  f.draw().head.fire('click');
  assert.deepEqual([...f.draw().related.ids], ['hive-one', 'hive-two']);
  f.ui.closeThread(f.cell.id);
  assert.equal(f.draw().related, undefined);
});


test('deep links select their message while scroll and restored focus keep that selection', (t) => {
  const f = fixture(t);
  f.hive.beads['hive-root'] = { id: 'hive-root' };
  for (const id of ['hive-one', 'hive-two']) f.hive.beads[id].parentId = 'hive-root';
  const thread = { id: 'topic', title: 'Work', beadId: 'hive-one', beads: ['hive-two'], retained: 2 };
  const messages = [{ id: 'first', threadId: 'topic', author: 'human', text: 'Unrelated', at: 1 }, { id: 'second', threadId: 'topic', author: 'human', text: 'hive-two', at: 2 }];
  f.cell.threads = [thread];
  f.ui.openDeepLink({ cellId: f.cell.id, thread, messageId: 'first', messages, more: false, anchorN: 3 }, f.hive.metaEpoch);
  let out = f.draw();
  assert.deepEqual([...out.related.ids], ['hive-one']);
  out.list.fire('scroll');
  f.ui.restoringFocus = () => true;
  out.list.querySelectorAll('.hive-message')[1].fire('focusin');
  assert.equal(f.ui.conversationMessage(f.cell.id, thread.id), 'first');
  f.ui.restoringFocus = () => false;
  const second = out.list.querySelectorAll('.hive-message')[1];
  second.fire('pointerdown');
  second.fire('focusin');
  assert.equal(f.ui.conversationMessage(f.cell.id, thread.id), 'first');
  second.fire('pointerup'); second.fire('click');
  assert.deepEqual([...f.draw().related.ids], ['hive-one', 'hive-two']);
  assert.equal(f.ui.selectedBeadId(), 'hive-one');
});

test('bead references do not match fragments of larger identifiers', async () => {
  const { beadReferences } = await import('./bead-references.js');
  assert.deepEqual(beadReferences('other-hive-one prefix_hive-two (hive-three), hive-four. hive-five.child hive-three'), ['hive-three', 'hive-four', 'hive-five.child']);
});

test('Escape widens a message selection from the map or conversation panel', (t) => {
  const f = fixture(t);
  f.hive.beads['hive-root'] = { id: 'hive-root', kind: 'goal' };
  Object.assign(f.hive, { cells: { [f.cell.id]: f.cell }, operations: [], launches: [], edges: [] });
  f.cell.bindings = [];
  f.ui.selectBead(null);
  f.cell.threads = [{ id: 'topic', title: 'Work', retained: 0 }];
  f.ui.openThreadFor(f.cell.id, 'topic');
  f.ui.selectConversationMessage(f.cell.id, 'topic', 'message');
  f.ui.setAllTopics(f.cell.id, true);
  const panels = cellPanels({ hive: f.hive, graph: { sessions: [] }, ui: f.ui, busy: () => false, send() {}, api: {}, notices: [] }, f.cell);
  panels.onKeyDown({ key: 'Escape' });
  assert.equal(f.ui.conversationMessage(f.cell.id, 'topic'), null);
});


function relationsFixture(t) {
  const f = fixture(t);
  f.hive.beads['hive-root'] = { id: 'hive-root' };
  for (const id of ['hive-one', 'hive-two']) f.hive.beads[id].parentId = 'hive-root';
  f.cell.threads = [{ id: 'topic', title: 'Work', retained: 1, count: 2, references: ['hive-two'] }];
  f.cell.messages = [{ id: 'new', n: 2, threadId: 'topic', author: 'human', text: 'hive-two', at: 2 }];
  f.ui.setAllTopics(f.cell.id, true);
  f.ui.openThreadFor(f.cell.id, 'topic');
  return f;
}

test('references from pruned cached history must leave the topic union', (t) => {
  const f = relationsFixture(t);
  f.ui.addHistory(f.cell.id, 'topic', f.hive.metaEpoch, {
    messages: [{ id: 'old', n: 1, threadId: 'topic', author: 'human', text: 'hive-one', at: 1 }],
    more: false, anchorN: 2,
  }, 2);
  assert.deepEqual([...f.draw().related.ids], ['hive-two']);
});

test('keyboard entry at Reply keeps focus connected after message selection redraw', (t) => {
  const f = relationsFixture(t);
  const previousCSS = globalThis.CSS;
  t.after(() => { globalThis.CSS = previousCSS; });
  globalThis.CSS = { escape: value => value };
  const root = document.createElement('div');
  root.querySelector = selector => descendants(root).find(el => el.dataset.focusKey === selector.match(/data-focus-key="([^"]+)"/)?.[1]) || null;
  let out = f.draw(); root.append(out.list);
  const select = f.ui.selectConversationMessage.bind(f.ui);
  f.ui.selectConversationMessage = (...args) => {
    select(...args);
    const focus = captureFocus(root);
    out = f.draw(); root.replaceChildren(out.list);
    restoreFocus(root, focus);
  };
  f.cell.messages[0].beadId = 'hive-two';
  f.cell.messages[0].delivery = { state: 'failed' };
  for (const label of ['Reply', 'Two', 'Send to queen']) {
    select(f.cell.id, 'topic', null);
    out = f.draw(); root.replaceChildren(out.list);
    const control = out.list.querySelectorAll('button').find(b => b.textContent === label);
    control.focus(); control.fire('focusin');
    assert.equal(root.contains(document.activeElement), true, label);
    assert.equal(document.activeElement.textContent, label);
  }
});

test('extraction must reject suffix fragments as it rejects prefix fragments', async () => {
  const { beadReferences } = await import('./bead-references.js');
  assert.deepEqual(beadReferences('hive-one-OTHER hive-two.child_name `hive-one-OTHER` \n```\nhive-two.child_name\n```'), []);
  assert.deepEqual(beadReferences('hive-one. hive-two, (hive-three) hive-four.child'), ['hive-one', 'hive-two', 'hive-three', 'hive-four.child']);
});


test('an empty server reference projection excludes cached published beads and text', async (t) => {
  const { relatedBeads } = await import('./conversation.js');
  const f = relationsFixture(t);
  const cached = [{ id: 'old', beadId: 'hive-one', text: 'hive-two' }];
  assert.deepEqual([...relatedBeads(f.hive, f.cell, { references: [] }, cached)], []);
  assert.deepEqual([...relatedBeads(f.hive, f.cell, { beadId: 'hive-two', references: [] }, cached)], ['hive-two']);
  assert.deepEqual([...relatedBeads(f.hive, f.cell, { references: [] }, cached, 'old')], ['hive-one', 'hive-two']);
  assert.deepEqual([...relatedBeads(f.hive, f.cell, {}, cached)], ['hive-one', 'hive-two']);
});

test('an older open topic uses the current relation projection instead of its cached summary', t => {
  const f = relationsFixture(t);
  const cached = { ...f.cell.threads[0], references: ['hive-one'] };
  f.ui.openThreadFor(f.cell.id, 'topic', cached);
  f.cell.threads = [];
  f.cell.messages = [];
  f.cell.topicRelations = { topic: { beadId: null, beads: [], references: ['hive-two'] } };
  assert.deepEqual([...f.draw().related.ids], ['hive-two']);
  f.cell.topicRelations = {};
  assert.deepEqual([...f.draw().related.ids], []);
});

test('hex reactions expose labels, selected state and legacy reactions read-only', t => {
  const f = topicFixture(t, ['m1', 'm2', 'm3']);
  f.cell.messages.find(m => m.id === 'm2').ack = { required: true, state: { kind: 'reaction', emoji: '👍' }, rev: 1 };
  const bar = descendants(f.draw().list).find(el => el.dataset.id === 'm2').querySelector('.hive-ack');
  const buttons = bar.querySelectorAll('button');
  assert.deepEqual(buttons.map(b => b.attributes['aria-label']), ['Read', 'Yes', 'No']);
  for (const b of buttons) {
    assert.equal(b.attributes.title, b.attributes['aria-label']);
    assert.equal(b.attributes.type, 'button');
    assert.ok(b.querySelector('svg'));
    assert.equal(b.querySelector('svg').attributes['aria-hidden'], 'true');
  }
  assert.ok(bar.textContent.includes('You reacted 👍'));
  assert.equal(buttons.some(b => b.attributes['aria-label'].includes('👍')), false);
  buttons[2].fire('click');
  assert.equal(f.sent.at(-1).reaction, 'decline');
  f.replies.at(-1).onReply({ ok: true, ack: { required: true, state: { kind: 'reaction', reaction: 'decline' }, rev: 2 } });
  assert.equal(descendants(f.draw().list).find(el => el.dataset.id === 'm2').querySelectorAll('button').find(b => b.attributes['aria-label'] === 'No').attributes['aria-pressed'], 'true');
});

for (const [state, label] of [[{ kind: 'read' }, 'Read'], [{ kind: 'reaction', reaction: 'approve' }, 'Yes'], [{ kind: 'reaction', reaction: 'decline' }, 'No']]) test(`stored ${label} state selects exactly its matching control`, t => {
  const f = topicFixture(t, ['m1', 'm2']);
  f.cell.messages.find(m => m.id === 'm2').ack = { required: true, state, rev: 2 };
  const bar = descendants(f.draw().list).find(el => el.dataset.id === 'm2').querySelector('.hive-ack');
  assert.deepEqual(bar.querySelectorAll('button').filter(b => b.attributes['aria-pressed'] === 'true').map(b => b.attributes['aria-label']), [label]);
});

test('clearing a reaction restores focus to an existing Read fallback', t => {
  const f = fixture(t), before = globalThis.CSS;
  t.after(() => { globalThis.CSS = before; });
  globalThis.CSS = { escape: value => value };
  f.ui.noteAck(f.cell.id, 'm2', { required: true, state: null, rev: 2 });
  const read = new Element('button');
  restoreFocus({ querySelector: selector => selector === '[data-focus-key="ack:m2:seen"]' ? read : null }, { focusKey: 'missing' });
  assert.equal(document.activeElement, read);
});

test('selected Yes toggles off silently and leaves its durable reply visible', t => {
  const f = topicFixture(t, ['m1', 'm2', 'm3']);
  const source = f.cell.messages.find(m => m.id === 'm2');
  source.ack = { required: true, state: { kind: 'reaction', reaction: 'approve', replyId: 'signal' }, rev: 1 };
  f.cell.messages.push({ id: 'signal', author: 'human', reaction: 'approve', text: 'Approved', at: 40, threadId: source.threadId, replyTo: 'm2', response: { required: true, answers: [] }, delivery: { state: 'delivered' } });
  const out = f.draw();
  const signal = out.list.children.find(el => el.dataset.id === 'signal');
  const link = signal.querySelector('.hive-reaction-reply');
  assert.equal(link.textContent, 'Yes');
  assert.equal(link.attributes.href, `#view=ext:hive:overview&hive=${f.cell.id}&topic=${source.threadId}&message=m2`);
  assert.ok(link.querySelector('svg'));
  assert.equal(signal.querySelector('.hive-ack'), null);
  assert.equal(signal.querySelector('.hive-quote'), null);
  assert.ok(signal.textContent.includes("Waiting for the queen's answer"));
  descendants(out.list).find(el => el.attributes['data-focus-key'] === 'ack:m2:approve').fire('click');
  assert.deepEqual(f.sent.at(-1), { type: 'hive-ack-undo', cellId: f.cell.id, messageId: 'm2', rev: 1 });
  f.replies.at(-1).onReply({ ok: true, ack: { required: true, state: null, rev: 2 } });
  assert.ok(f.draw().list.children.find(el => el.dataset.id === 'signal'));
});

function nativeFixture(t, audience = 'human') {
  const f = fixture(t), id = 'hreq_123456789abc';
  f.cell.inbox = { human: { count: 0, ids: [] }, queen: { count: 0, ids: [] } };
  f.cell.requests = { [id]: { id, title: 'API decision', body: 'Keep compatibility?', state: 'open', audience, revision: 3, routeRevision: 2, createdAt: 1, requesterSessionId: 'worker', messageId: 'native-message', threadId: thr } };
  f.cell.requestCounts = { human: audience === 'human' ? 1 : 0, queen: audience === 'queen' ? 1 : 0 };
  f.cell.threads = [{ id: thr, title: 'API decision', beads: [], count: 1, retained: 1, lastAt: 1 }];
  f.cell.messages = [{ id: 'native-message', requestId: id, author: 'session', text: 'API decision', at: 1, n: 1, threadId: thr }];
  f.ui.setAllTopics(f.cell.id, true);
  return { ...f, id };
}
test('merged Inbox opens the canonical request topic and preserves its answer draft on revision change', t => {
  const f = nativeFixture(t);
  const filter = descendants(f.draw().head).find(el => el.tagName === 'button' && el.textContent.startsWith('Inbox'));
  assert.ok(filter); filter.fire('click');
  const target = parseHiveLink(f.draw().list.querySelector('.hive-topic-btn').attributes.href);
  assert.equal(target.messageId, null);
  f.ui.openDeepLink({ ...target, thread: f.cell.threads[0], messages: f.cell.messages, more: false, anchorN: 2 }, f.hive.metaEpoch);
  let out = f.draw();
  assert.match(out.list.textContent, /Keep compatibility/);
  const text = out.list.querySelector('textarea');
  assert.ok(text); text.value = 'Keep the API'; text.fire('input');
  f.cell.requests[f.id].routeRevision++;
  out = f.draw();
  assert.equal(out.list.querySelector('textarea').value, 'Keep the API');
  assert.match(out.list.textContent, /changed/);
  const review = descendants(out.list).find(el => el.tagName === 'button' && el.textContent === 'Review current request'); review.fire('click');
  out = f.draw();
  descendants(out.list).find(el => el.tagName === 'button' && el.textContent === 'Answer request').fire('click');
  assert.equal(f.sent.at(-1).type, 'hive-request-answer');
  assert.equal(f.sent.at(-1).request_id, f.id);
  assert.equal(f.sent.at(-1).text, 'Keep the API');
});
test('Waiting for queen contains only human messages, never native worker requests', t => {
  const f = nativeFixture(t, 'queen');
  f.ui.setInboxView(f.cell.id, 'queen');
  const out = f.draw();
  assert.doesNotMatch(out.list.textContent, /Worker request|API decision/);
  assert.equal(out.list.querySelector('textarea'), null);
});

test('merged Inbox includes needs across the cell despite a bead selection', t => {
  const f = nativeFixture(t);
  f.ui.setAllTopics(f.cell.id, false);
  f.cell.requests[f.id].beadId = 'hive-two';
  f.ui.setInboxView(f.cell.id, 'needs');
  const out = f.draw();
  assert.equal(f.ui.inboxView(f.cell.id), 'human');
  assert.match(out.list.textContent, /API decision/);
  assert.equal(out.head.querySelector('.hive-inbox-filters').querySelector('.hive-inbox-count').textContent, '1');
});

test('rail badge stays empty when cell metadata is unavailable', t => {
  const f = fixture(t);
  assert.equal(f.view.badge({}), 0);
  f.hive.metadataError = 'Corrupt metadata';
  assert.equal(f.view.badge({}), 0);
});

test('visibility changes discard old numbered pages and late responses while preserving answer drafts', t => {
  const f = nativeFixture(t);
  f.cell.conversationRevision = 'visible-one';
  f.draw();
  const epoch = `${f.hive.metaEpoch}:visible-one`;
  f.ui.addHistory(f.cell.id, thr, epoch, { messages: [{ id: 'old-page', threadId: thr, n: 1, text: 'Prior question' }], anchorN: 2, more: false, conversationRevision: 'visible-one' });
  f.ui.setDraftFor(`request:${f.id}`, 'Preserved draft');
  assert.ok(f.ui.historyFor(f.cell.id, thr, epoch));
  f.cell.conversationRevision = 'visible-two';
  f.draw();
  assert.equal(f.ui.historyFor(f.cell.id, thr, epoch), null);
  f.ui.addHistory(f.cell.id, thr, epoch, { messages: [{ id: 'late-page', n: 1 }], anchorN: 2, conversationRevision: 'visible-one' });
  assert.equal(f.ui.historyFor(f.cell.id, thr, epoch), null);
  assert.equal(f.ui.draftFor(`request:${f.id}`), 'Preserved draft');
});

test('a deep-link response from an older audience view is refreshed before opening', t => {
  const f = fixture(t), previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  const listeners = [], win = {
    location: { hash: '#view=ext:hive:overview' },
    history: { replaceState(_state, _title, hash) { win.location.hash = hash; } },
    addEventListener(type, fn) { if (type === 'hashchange') listeners.push(fn); }, removeEventListener() {},
  };
  globalThis.window = win;
  const sent = [];
  let reply, view;
  client.register({ api: { storage: f.storage, state: () => ({ hive }), act: (type, args) => { sent.push({ type, ...args }); return new Promise(() => {}); } }, register(type, entry) { if (type === 'view') view = entry; }, onMessage(fn) { reply = fn; } });
  f.cell.conversationRevision = 'current';
  const hive = { cells: { [f.cell.id]: f.cell }, metaEpoch: f.hive.metaEpoch };
  view.update(null, null, { hive });
  win.location.hash = `#view=ext:hive:overview&hive=${f.cell.id}&topic=${thr}&message=msg_target`;
  for (const fn of listeners) fn();
  resolveLink(hive);
  const frame = { op: 'hive-deep-link', requestId: sent[0].requestId, ok: true, cellId: f.cell.id, thread: { id: thr }, messageId: 'msg_target', messages: [], anchorN: 1 };
  reply({ ...frame, conversationRevision: 'obsolete' });
  assert.equal(sent.length, 2);
  reply({ ...frame, requestId: sent[1].requestId, conversationRevision: 'current' });
  assert.equal(f.ui.linkedMessage(f.cell.id, thr).messageId, 'msg_target');
});

for (const action of ['answer', 'dismiss']) for (const list of [false, true]) test(`request ${action} retains focus on ${list ? 'Needs you list' : 'settled card'}`, t => {
  const f = fixture(t), originalCSS = globalThis.CSS;
  globalThis.CSS = { escape: value => value };
  t.after(() => { globalThis.CSS = originalCSS; });
  const r = { id: 'hreq_focus', title: 'Decision', body: 'Choose', audience: 'human', state: 'open', revision: 1, routeRevision: 1 };
  f.cell.requests = { [r.id]: r };
  let reply;
  const ctx = { busy: () => false, notice() {}, send: (_frame, callbacks) => { reply = callbacks.onReply; } };
  const draw = () => {
    const root = list ? requestList({ cell: f.cell, kind: 'needs', ui: f.ui, ctx }) : requestCard(r, { cell: f.cell, ui: f.ui, ctx });
    for (const el of descendants(root)) el.disabled = Object.hasOwn(el.attributes, 'disabled');
    root.querySelector = selector => descendants(root).find(el => el.dataset.focusKey === selector.match(/data-focus-key="([^"]+)"/)?.[1]) || null;
    return root;
  };
  f.ui.setDraftFor(`request:${r.id}`, 'Proceed');
  const before = draw(), button = descendants(before).find(el => el.tagName === 'button' && el.textContent === (action === 'answer' ? 'Answer request' : 'Dismiss request'));
  button.focus();
  const focus = captureFocus(before);
  button.fire('click');
  const pending = draw();
  restoreFocus(pending, focus);
  assert.equal(document.activeElement.tagName, 'article');
  const pendingFocus = captureFocus(pending);
  reply({ ok: true });
  Object.assign(r, { state: action === 'answer' ? 'answered' : 'dismissed', delivery: { state: 'delivered' } });
  const after = draw();
  restoreFocus(after, pendingFocus);
  assert.equal(document.activeElement, after);
  assert.equal(after.attributes.tabindex, '-1');
});

test('a timed request card shows a countdown and an untimed one does not', t => {
  const f = fixture(t), r = { id: 'hreq_timed0000000', title: 'Pick A or B', body: 'Choose', state: 'open', audience: 'human', revision: 1, routeRevision: 1, contentRevision: 1 };
  const draw = request => requestCard(request, { cell: f.cell, graph: {}, api: {}, ui: f.ui, ctx: { busy: () => false, send() {}, notice() {} } });
  const timer = card => card.querySelector('.hive-countdown');
  assert.equal(timer(draw(r)), null);
  const card = draw({ ...r, expiresAt: Date.now() + 12 * 60000 - 500 });
  assert.equal(timer(card).textContent, '12 min left');
  assert.equal(timer(card).attributes.role, 'timer');
  assert.match(card.textContent, /Needs you · 12 min left/);
  assert.equal(timer(draw({ ...r, expiresAt: Date.now() + 30500 })).textContent, '31 seconds left');
  assert.equal(timer(draw({ ...r, expiresAt: Date.now() - 1 })).textContent, 'Expired');
  assert.equal(timer(draw({ ...r, state: 'resolved', expiresAt: Date.now() + 60000 })), null);
});

test('request option buttons answer once with optional note and preserve drafts on stale rejection', t => {
  const f = fixture(t), r = { id: 'hreq_123456789abc', title: 'API?', body: 'Choose', state: 'open', audience: 'human', revision: 1, routeRevision: 1, contentRevision: 1, options: [{ id: 'keep', label: 'Keep (Recommended)', description: 'Compatibility' }, { id: 'replace', label: 'Replace' }] };
  const draw = request => requestCard(request, { cell: f.cell, graph: {}, api: {}, ui: f.ui, ctx: { busy: () => false, send: (frame, opts) => { f.sent.push(frame); f.replies.push(opts); }, notice() {} } });
  let card = draw(r);
  assert.match(card.textContent, /1Keep \(Recommended\)Compatibility2Replace/);
  const ta = card.querySelector('textarea');
  assert.equal(ta.attributes.maxlength, '4000');
  assert.match(card.textContent, /Your answer, or a note with your choice/);
  ta.value = 'after lunch'; ta.fire('input');
  card.querySelector('.hive-request-option').fire('click');
  card.querySelector('.hive-request-option').fire('click');
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].option_id, 'keep');
  assert.equal(f.sent[0].text, 'after lunch');
  f.replies[0].onReply({ ok: false, code: 'conflict' });
  card = draw({ ...r, revision: 2, contentRevision: 2 });
  assert.equal(card.querySelector('textarea').value, 'after lunch');
  assert.ok(card.querySelector('.hive-request-option').attributes.disabled !== undefined);
  assert.match(card.textContent, /draft is kept/);
  descendants(card).find(el => el.tagName === 'button' && el.textContent === 'Review current request').fire('click');
  card = draw({ ...r, revision: 2, contentRevision: 2 });
  card.querySelector('.hive-request-option').fire('click');
  assert.equal(f.sent.at(-1).revision, 2);
  f.replies.at(-1).onReply({ ok: true });
  assert.equal(f.ui.draftFor(`request:${r.id}`), '');
});

test('multi-question card steps one question at a time, never preselects, and submits every answer once', t => {
  const f = fixture(t);
  const r = { id: 'hreq_abcdefabcdef', title: 'Importer plan', body: 'Three choices', state: 'open', audience: 'human', revision: 1, routeRevision: 1, contentRevision: 1, options: [], questions: [
    { id: 'branch', title: 'Which branch?', body: 'Release is frozen.', options: [{ id: 'main', label: 'main (Recommended)' }, { id: 'release', label: 'release-4.2' }] },
    { id: 'flag', title: 'Behind a flag?', options: [{ id: 'yes', label: 'Yes (Recommended)' }, { id: 'no', label: 'No' }] },
    { id: 'notes', title: 'Release notes?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No (Recommended)' }] },
  ] };
  const draw = request => requestCard(request, { cell: f.cell, graph: {}, api: {}, ui: f.ui, ctx: { busy: () => false, send: (frame, opts) => { f.sent.push(frame); f.replies.push(opts); }, notice() {} } });
  const button = (card, text) => descendants(card).find(el => el.tagName === 'button' && el.textContent === text);
  let card = draw(r);
  assert.match(card.textContent, /Needs you · 3 questions/);
  assert.match(card.textContent, /Question 1 of 3/);
  assert.match(card.textContent, /Which branch\?Release is frozen\./);
  assert.doesNotMatch(card.textContent, /Behind a flag/);
  const options = card.querySelectorAll('.hive-request-option');
  assert.equal(options.length, 2);
  assert.match(options[0].attributes.class, /is-recommended/);
  assert.match(options[0].textContent, /^1mainRecommended$/);
  assert.deepEqual(options.map(o => o.attributes['aria-pressed']), ['false', 'false']);
  assert.ok(button(card, '‹ Back').attributes.disabled !== undefined);
  options[1].fire('click');
  card = draw(r);
  assert.match(card.textContent, /Question 2 of 3/);
  const ta = card.querySelector('textarea');
  ta.value = 'Only for beta users'; ta.fire('input');
  button(card, 'Next ›').fire('click');
  card = draw(r);
  assert.match(card.textContent, /Question 3 of 3/);
  button(card, 'Skip question').fire('click');
  card = draw(r);
  assert.match(card.textContent, /Review · 3 questions/);
  assert.match(card.textContent, /Which branch\?ChangeChoice: release-4\.2Behind a flag\?ChangeYour answer: Only for beta usersRelease notes\?ChangeSkipped/);
  assert.equal(f.sent.length, 0);
  descendants(card).find(el => el.attributes['aria-label'] === 'Change answer to Which branch?').fire('click');
  card = draw(r);
  assert.match(card.textContent, /Question 1 of 3/);
  assert.deepEqual(card.querySelectorAll('.hive-request-option').map(o => o.attributes['aria-pressed']), ['false', 'true']);
  button(card, 'Next ›').fire('click'); card = draw(r);
  button(card, 'Next ›').fire('click'); card = draw(r);
  button(card, 'Review answers ›').fire('click'); card = draw(r);
  button(card, 'Submit answers').fire('click');
  button(card, 'Submit answers').fire('click');
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].type, 'hive-request-answer');
  assert.deepEqual(f.sent[0].answers, [
    { question_id: 'branch', option_id: 'release', text: null },
    { question_id: 'flag', option_id: null, text: 'Only for beta users' },
    { question_id: 'notes', option_id: null, text: null },
  ]);
  assert.equal(f.sent[0].option_id, undefined);
  f.replies[0].onReply({ ok: true });
  assert.equal(f.ui.draftFor(`request:${r.id}:q:flag`), '');
  const answered = draw({ ...r, state: 'answered', delivery: { state: 'delivered' }, answer: { author: 'human', optionId: null, text: null, answers: [{ questionId: 'branch', optionId: 'release', text: null }, { questionId: 'flag', optionId: null, text: 'Only for beta users' }, { questionId: 'notes', optionId: null, text: null }] } });
  assert.match(answered.textContent, /Human answerWhich branch\?Choice: release-4\.2Behind a flag\?Answer: Only for beta usersRelease notes\?Skipped/);
});

test('multi-question review step submits on Ctrl or Cmd+Enter and stays on the review until the answer lands', t => {
  const f = fixture(t);
  const q = (id, labels) => ({ id, title: `${id}?`, options: labels.map((label, i) => ({ id: `${id}-${i}`, label })) });
  const r = { id: 'hreq_aa11bb22cc33', title: 'Two', body: 'Two choices', state: 'open', audience: 'human', revision: 1, routeRevision: 1, contentRevision: 1, options: [], questions: [q('a', ['A (Recommended)', 'B']), q('b', ['C', 'D (Recommended)'])] };
  const draw = request => requestCard(request, { cell: f.cell, graph: {}, api: {}, ui: f.ui, ctx: { busy: () => false, send: (frame, opts) => { f.sent.push(frame); f.replies.push(opts); }, notice() {} } });
  const button = (card, text) => descendants(card).find(el => el.tagName === 'button' && el.textContent === text);
  const review = card => card.querySelector('.hive-request-question');
  const key = (card, props) => { const e = { prevented: false }; review(card).fire('keydown', { key: 'Enter', preventDefault() { e.prevented = true; }, stopPropagation() {}, ...props }); return e; };
  let card = draw(r);
  card.querySelectorAll('.hive-request-option')[1].fire('click'); card = draw(r);
  button(card, 'Skip question').fire('click'); card = draw(r);
  assert.match(card.textContent, /Review · 2 questions/);
  assert.equal(key(card, {}).prevented, false);
  assert.equal(f.sent.length, 0);
  assert.equal(key(card, { ctrlKey: true }).prevented, true);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].answers, [{ question_id: 'a', option_id: 'a-1', text: null }, { question_id: 'b', option_id: null, text: null }]);
  card = draw(r);
  key(card, { metaKey: true });
  assert.equal(f.sent.length, 1);
  f.replies[0].onReply({ ok: true });
  card = draw(r);
  assert.doesNotMatch(card.textContent, /Question 1 of 2/);
  assert.match(card.textContent, /Review · 2 questions/);
  assert.match(card.textContent, /a\?ChangeChoice: Bb\?ChangeSkipped/);
  assert.ok(button(card, 'Answers sent').attributes.disabled !== undefined);
  assert.ok(button(card, '‹ Back').attributes.disabled !== undefined);
  key(card, { metaKey: true });
  assert.equal(f.sent.length, 1);
  assert.equal(f.ui.requestSteps(r.id), null);
  const answered = { ...r, state: 'answered', revision: 2, delivery: { state: 'delivered' }, answer: { author: 'human', optionId: null, text: null, answers: [{ questionId: 'a', optionId: 'a-1', text: null }, { questionId: 'b', optionId: null, text: null }] } };
  card = draw(answered);
  assert.match(card.textContent, /Human answera\?Choice: Bb\?Skipped/);
  card = draw(r);
  assert.match(card.textContent, /Question 1 of 2/);
});

test('multi-question review step on Cmd+Enter waits for at least one answer', t => {
  const f = fixture(t);
  const q = id => ({ id, title: `${id}?`, options: [{ id: 'y', label: 'Yes (Recommended)' }, { id: 'n', label: 'No' }] });
  const r = { id: 'hreq_dd44ee55ff66', title: 'Two', body: 'Two choices', state: 'open', audience: 'human', revision: 1, routeRevision: 1, contentRevision: 1, options: [], questions: [q('a'), q('b')] };
  const draw = request => requestCard(request, { cell: f.cell, graph: {}, api: {}, ui: f.ui, ctx: { busy: () => false, send: (frame, opts) => { f.sent.push(frame); f.replies.push(opts); }, notice() {} } });
  const button = (card, text) => descendants(card).find(el => el.tagName === 'button' && el.textContent === text);
  let card = draw(r);
  button(card, 'Skip question').fire('click'); card = draw(r);
  button(card, 'Skip question').fire('click'); card = draw(r);
  card.querySelector('.hive-request-question').fire('keydown', { key: 'Enter', metaKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(f.sent.length, 0);
});

test('multi-question card requires one answer before submit and keeps valid picks after a revision', t => {
  const f = fixture(t);
  const q = (id, labels) => ({ id, title: `${id}?`, options: labels.map((label, i) => ({ id: `${id}-${i}`, label })) });
  const r = { id: 'hreq_fedcbafedcba', title: 'Two', body: 'Two choices', state: 'open', audience: 'human', revision: 1, routeRevision: 1, contentRevision: 1, options: [], questions: [q('a', ['A (Recommended)', 'B']), q('b', ['C', 'D (Recommended)'])] };
  const draw = request => requestCard(request, { cell: f.cell, graph: {}, api: {}, ui: f.ui, ctx: { busy: () => false, send: (frame, opts) => { f.sent.push(frame); f.replies.push(opts); }, notice() {} } });
  const button = (card, text) => descendants(card).find(el => el.tagName === 'button' && el.textContent === text);
  let card = draw(r);
  button(card, 'Skip question').fire('click'); card = draw(r);
  button(card, 'Skip question').fire('click'); card = draw(r);
  assert.match(card.textContent, /Answer at least one question, or dismiss the request\./);
  assert.ok(button(card, 'Submit answers').attributes.disabled !== undefined);
  assert.equal(button(card, 'Dismiss request').attributes.disabled, undefined);
  button(card, '‹ Back').fire('click'); card = draw(r);
  button(card, '‹ Back').fire('click'); card = draw(r);
  card.querySelectorAll('.hive-request-option')[1].fire('click'); card = draw(r);
  card.querySelectorAll('.hive-request-option')[1].fire('click');
  const revised = { ...r, revision: 2, contentRevision: 2, questions: [r.questions[0], { ...q('b', ['E (Recommended)', 'F']), options: [{ id: 'e', label: 'E (Recommended)' }, { id: 'f', label: 'F' }] }] };
  card = draw(revised);
  assert.match(card.textContent, /questions changed|request or route changed/);
  button(card, 'Review current request').fire('click');
  card = draw(revised);
  assert.match(card.textContent, /Review · 2 questions/);
  assert.match(card.textContent, /a\?ChangeChoice: Bb\?ChangeSkipped/);
});

test('multi-question card keeps its step, picks and skips across a reload and clears them once answered', t => {
  const f = fixture(t);
  const q = (id, labels) => ({ id, title: `${id}?`, options: labels.map((label, i) => ({ id: `${id}-${i}`, label })) });
  const r = { id: 'hreq_0123456789ab', title: 'Three', body: 'Three choices', state: 'open', audience: 'human', revision: 1, routeRevision: 1, contentRevision: 1, options: [], questions: [q('a', ['A (Recommended)', 'B']), q('b', ['C', 'D (Recommended)']), q('c', ['E (Recommended)', 'F'])] };
  const ctx = { busy: () => false, send: (frame, opts) => { f.sent.push(frame); f.replies.push(opts); }, notice() {} };
  const draw = (ui, request = r) => requestCard(request, { cell: f.cell, graph: {}, api: {}, ui, ctx });
  const button = (card, text) => descendants(card).find(el => el.tagName === 'button' && el.textContent === text);
  let card = draw(f.ui);
  card.querySelectorAll('.hive-request-option')[1].fire('click'); card = draw(f.ui);
  card.querySelector('textarea').value = 'Kept words'; card.querySelector('textarea').fire('input');
  button(card, 'Skip question').fire('click'); card = draw(f.ui);
  card.querySelector('textarea').value = 'Third answer'; card.querySelector('textarea').fire('input');
  let ui = createUi();
  card = draw(ui);
  assert.match(card.textContent, /Question 3 of 3/);
  assert.equal(card.querySelector('textarea').value, 'Third answer');
  button(card, '‹ Back').fire('click'); card = draw(ui);
  assert.match(card.textContent, /Skipped\. Pick an option/);
  assert.equal(card.querySelector('textarea').value, 'Kept words');
  button(card, '‹ Back').fire('click'); card = draw(ui);
  assert.deepEqual(card.querySelectorAll('.hive-request-option').map(el => el.attributes['aria-pressed']), ['false', 'true']);
  ui = createUi();
  card = draw(ui);
  assert.match(card.textContent, /Question 1 of 3/);
  card = draw(ui, { ...r, revision: 2, contentRevision: 2 });
  assert.match(card.textContent, /request or route changed/);
  card = draw(ui);
  button(card, 'Next ›').fire('click'); card = draw(ui);
  button(card, 'Next ›').fire('click'); card = draw(ui);
  button(card, 'Review answers ›').fire('click'); card = draw(ui);
  assert.match(card.textContent, /a\?ChangeChoice: Bb\?ChangeSkippedc\?ChangeYour answer: Third answer/);
  button(card, 'Submit answers').fire('click');
  assert.deepEqual(f.sent.at(-1).answers, [{ question_id: 'a', option_id: 'a-1', text: null }, { question_id: 'b', option_id: null, text: null }, { question_id: 'c', option_id: null, text: 'Third answer' }]);
  f.replies.at(-1).onReply({ ok: true });
  const fresh = createUi();
  assert.equal(fresh.requestSteps(r.id), null);
  assert.equal(fresh.draftFor(`request:${r.id}:q:c`), '');
});

test('a text-only first answer keeps the revision guard across a reload until the text is cleared', t => {
  const f = fixture(t);
  const r = { id: 'hreq_0a1b2c3d4e5f', title: 'Two', body: 'Two choices', state: 'open', audience: 'human', revision: 1, routeRevision: 1, contentRevision: 1, options: [], questions: ['a', 'b'].map(id => ({ id, title: `${id}?`, options: [{ id: 'yes', label: 'Yes (Recommended)' }, { id: 'no', label: 'No' }] })) };
  const draw = (ui, request = r) => requestCard(request, { cell: f.cell, graph: {}, api: {}, ui, ctx: f.ctx });
  const revised = { ...r, revision: 2, contentRevision: 2, questions: [{ ...r.questions[0], title: 'A different decision?' }, r.questions[1]] };
  const text = draw(f.ui).querySelector('textarea');
  text.value = 'Answer to the original'; text.fire('input');
  let ui = createUi();
  assert.equal(ui.draftFor(`request:${r.id}:q:a`), 'Answer to the original');
  assert.match(draw(ui, revised).textContent, /request or route changed/);
  const again = draw(f.ui).querySelector('textarea');
  again.value = ''; again.fire('input');
  ui = createUi();
  assert.equal(ui.requestSteps(r.id), null);
  assert.doesNotMatch(draw(ui, revised).textContent, /request or route changed/);
});

test('multi-question card answers a question whose id is an Object prototype key', t => {
  const f = fixture(t);
  const r = { id: 'hreq_ba9876543210', title: 'Two', body: 'Two choices', state: 'open', audience: 'human', revision: 1, routeRevision: 1, contentRevision: 1, options: [], questions: ['constructor', 'b'].map(id => ({ id, title: `${id}?`, options: [{ id: 'yes', label: 'Yes (Recommended)' }, { id: 'no', label: 'No' }] })) };
  const ctx = { busy: () => false, send: (frame, opts) => { f.sent.push(frame); f.replies.push(opts); }, notice() {} };
  const draw = ui => requestCard(r, { cell: f.cell, graph: {}, api: {}, ui, ctx });
  const button = (card, text) => descendants(card).find(el => el.tagName === 'button' && el.textContent === text);
  let card = draw(f.ui);
  assert.doesNotMatch(card.textContent, /Skipped\. Pick an option/);
  card.querySelectorAll('.hive-request-option')[1].fire('click'); card = draw(f.ui);
  button(card, 'Skip question').fire('click');
  card = draw(createUi());
  assert.match(card.textContent, /constructor\?ChangeChoice: Nob\?ChangeSkipped/);
  button(card, 'Submit answers').fire('click');
  assert.deepEqual(f.sent.at(-1).answers, [{ question_id: 'constructor', option_id: 'no', text: null }, { question_id: 'b', option_id: null, text: null }]);
});

test('moving topic text into a skipped question un-skips it', t => {
  const f = nativeFixture(t);
  const r = f.cell.requests[f.id];
  Object.assign(r, { options: [], contentRevision: 1, questions: ['a', 'b'].map(id => ({ id, title: `${id}?`, options: [{ id: 'yes', label: 'Yes (Recommended)' }, { id: 'no', label: 'No' }] })) });
  const draw = () => requestCard(r, { cell: f.cell, graph: {}, api: {}, ui: f.ui, ctx: f.ctx });
  const button = (card, text) => descendants(card).find(el => el.tagName === 'button' && el.textContent === text);
  let card = draw();
  card.querySelectorAll('.hive-request-option')[0].fire('click'); card = draw();
  button(card, 'Skip question').fire('click');
  const css = globalThis.CSS; globalThis.CSS = { escape: s => s }; t.after(() => { globalThis.CSS = css; });
  document.querySelector = () => null;
  f.ui.openThreadFor(f.cell.id, thr);
  const out = f.draw();
  out.textarea.value = 'Do something else'; out.textarea.fire('input');
  button(out.composer, 'Answer it').fire('click');
  assert.equal(f.ui.draftFor(`request:${r.id}:q:b`), 'Do something else');
  card = draw();
  assert.match(card.textContent, /Question 2 of 2/);
  assert.doesNotMatch(card.textContent, /Skipped\. Pick an option/);
  button(card, 'Review answers ›').fire('click'); card = draw();
  assert.match(card.textContent, /b\?ChangeYour answer: Do something else/);
  button(card, 'Submit answers').fire('click');
  assert.deepEqual(f.sent.at(-1).answers, [{ question_id: 'a', option_id: 'yes', text: null }, { question_id: 'b', option_id: null, text: 'Do something else' }]);
});

test('refreshing message relations preserves message nodes and selects from current state', (t) => {
  const f = relationsFixture(t);
  f.cell.messages.unshift({ id: 'older', n: 1, threadId: 'topic', author: 'human', text: 'hive-one', at: 1 });
  const out = f.draw();
  const messages = out.list.querySelectorAll('.hive-message');
  const selected = new Set();
  for (const message of messages) message.classList.toggle = (name, on) => { if (name === 'is-conversation-selected') on ? selected.add(message.dataset.id) : selected.delete(message.dataset.id); };
  f.ui.selectConversationMessage(f.cell.id, 'topic', 'older');
  out.related.refresh();
  assert.deepEqual([...out.related.ids], ['hive-one']);
  assert.deepEqual([...selected], ['older']);
  f.ui.selectConversationMessage(f.cell.id, 'topic', 'new');
  out.related.refresh();
  assert.deepEqual([...out.related.ids], ['hive-two']);
  assert.deepEqual([...selected], ['new']);
  f.ui.selectConversationMessage(f.cell.id, 'topic', null);
  out.related.refresh();
  assert.deepEqual([...out.related.ids], ['hive-two']);
  assert.equal(selected.size, 0);
  assert.deepEqual(out.list.querySelectorAll('.hive-message'), messages);
});


test('only the open topic loads relations, once per metadata version, and late replies are discarded', t => {
  const f = relationsFixture(t);
  f.hive.metaVersion = 1;
  f.draw(); f.draw();
  assert.equal(f.relationRequests.length, 1);
  const first = f.relationRequests[0];
  assert.equal(first.frame.threadId, 'topic');
  first.opts.onReply({ ok: true, relations: { references: ['hive-one'] } });
  assert.deepEqual([...f.draw().related.ids], ['hive-one']);
  f.hive.metaVersion = 2;
  f.draw();
  assert.equal(f.relationRequests.length, 2);
  first.opts.onReply({ ok: true, relations: { references: ['hive-one'] } });
  f.relationRequests[1].opts.onReply({ ok: true, relations: { references: [] } });
  assert.deepEqual([...f.draw().related.ids], []);
  f.ui.closeThread(f.cell.id);
  f.draw();
  assert.equal(f.relationRequests.length, 2);
  f.relationRequests[1].opts.onReply({ ok: true, relations: { references: ['hive-one'] } });
  f.ui.openThreadFor(f.cell.id, 'topic');
  assert.deepEqual([...f.draw().related.ids], ['hive-two']);
  assert.equal(f.relationRequests.length, 3);
});

test('a missing root removes the open conversation read listeners without throwing', t => {
  const f = topicFixture(t, ['m2']);
  Object.assign(f.hive, { cells: { [f.cell.id]: f.cell }, operations: [], launches: [] });
  f.hive.beads[f.cell.rootBeadId] = { id: f.cell.rootBeadId, title: 'Root', status: 'open' };
  f.cell.bindings = [];
  f.ui.selectBead(null);
  const ctx = { hive: f.hive, graph: { sessions: [] }, ui: f.ui, api: {}, notices: [], busy: () => false, send() {}, notice() {} };
  const panel = cellPanels(ctx, f.cell).dock.querySelector('.hive-conversation');
  assert.equal(panel.events.focusin.length, 1);
  delete f.hive.beads[f.cell.rootBeadId];
  assert.equal(cellPanels(ctx, f.cell).dock, null);
  assert.equal(panel.events.focusin.length, 0);
  assert.equal(panel.events.wheel.length, 0);
});

test('the conversation renderer accepts transport-only ctx without an explicit UI cache version', t => {
  const f = fixture(t);
  const args = { cell: f.cell, hive: f.hive, graph: { sessions: [] }, api: {}, ui: f.ui, ctx: f.ctx };
  const first = renderConversation(args);
  f.ui.setTopicAbout(f.cell.id, 'hive-two');
  const next = renderConversation(args);
  assert.notEqual(first, next);
  assert.ok(next.composer.textContent.includes('Two'));
});

for (const source of ['manual', 'auto-read']) test(`${source} callbacks keep counts aligned through read and Undo snapshots`, async t => {
  const { humanConversationDoc, inboxSlice, threadSummary, threadIndex } = await import('../server/conversation.js');
  const f = autoReadFixture(t);
  const original = f.cell.messages[0];
  const other = { ...queen('other', 2), threadId: 'thr_other' };
  const summary = m => threadSummary({ id: m.threadId, title: m.id, count: 1 }, threadIndex([m]).get(m.threadId));
  const pending = summary(original), otherTopic = summary(other);
  const inbox = messages => inboxSlice(humanConversationDoc({ conversation: { [f.cell.id]: messages }, threads: { [f.cell.id]: { [original.threadId]: pending, [other.threadId]: otherTopic } } }, f.cell.id), f.cell.id, 'human');
  f.cell.messages.push(other);
  f.cell.threads = [pending, otherTopic];
  f.cell.inbox = { human: inbox([original, other]), queen: { count: 0, ids: [], rev: 0 } };
  f.ui.addOlderTopics(f.cell.id, f.hive.metaEpoch, [pending], false, null);
  f.draw();
  if (source === 'auto-read') f.settle();
  else descendants(f.current().list).find(el => el.dataset.focusKey === 'ack:auto_0:seen').fire('click');
  const ack = { required: true, state: READ, rev: 1 };
  f.replies.at(-1).onReply({ ok: true, ack, acks: [{ messageId: 'auto_0', ack }], inboxRev: inbox([{ ...original, ack }, other]).rev });
  const hideOlder = () => {
    f.cell.messages = [other]; f.cell.threads = [otherTopic];
    f.ui.closeThread(f.cell.id); f.ui.setAllTopics(f.cell.id, true);
  };
  const count = () => Number(f.draw().head.querySelector('.hive-inbox-filters').querySelector('.hive-inbox-count')?.textContent || 0);
  hideOlder();
  assert.equal(count(), 1);
  f.cell.inbox.human = inbox([original, { ...other, ack: { required: true, state: null, rev: 2 } }]);
  assert.equal(count(), 1);
  f.cell.inbox.human = inbox([{ ...original, ack }, other]);
  assert.equal(count(), 1);
  const approved = { required: true, state: { kind: 'reaction', reaction: 'approve' }, rev: 1 };
  const settled = summary({ ...original, ack: approved });
  f.ui.addOlderTopics(f.cell.id, f.hive.metaEpoch, [settled], false, null);
  f.cell.messages = [{ ...original, ack: approved }, other]; f.cell.threads = [settled, otherTopic];
  f.ui.openThreadFor(f.cell.id, settled.id, settled);
  descendants(f.draw().list).find(el => el.dataset.focusKey === 'ack:auto_0:approve').fire('click');
  f.replies.at(-1).onReply({ ok: true, ack: { required: true, state: null, rev: 2 }, inboxRev: inbox([{ ...original, ack: { required: true, state: null, rev: 2 } }, other]).rev });
  hideOlder();
  assert.equal(count(), 2);
  f.cell.inbox.human = inbox([{ ...original, ack }, { ...other, ack: { required: true, state: null, rev: 4 } }]);
  assert.equal(count(), 2);
  f.cell.inbox.human = inbox([{ ...original, ack: { required: true, state: null, rev: 2 } }, other]);
  assert.equal(count(), 2);
});

test('message arrivals retain the connected list and unchanged rows during scrolling', t => {
  const f = fixture(t);
  f.cell.messages = Array.from({ length: 12 }, (_, i) => ({ id: `scroll_${i}`, author: 'human', text: `Message ${i}`, at: 1 }));
  delete f.cell.threads;
  const first = f.draw();
  document.body.append(first.list);
  const row = first.list.children[3];
  first.list.scrollTop = 450;
  first.list.fire('wheel', { deltaY: -30 });
  f.cell.messages.push({ id: 'arrival', author: 'human', text: 'New message', at: 1 });
  const next = f.draw();
  assert.equal(next.list, first.list, 'the scroller must remain connected during a message update');
  assert.equal(next.list.parentElement, document.body);
  assert.equal(next.list.children[3], row, 'unchanged message rows stay connected');
  assert.equal(next.list.scrollTop, 450);
  assert.ok(next.list.textContent.includes('New message'));
});

test('topic updates retain unchanged rows but replace revised acknowledgement handlers', t => {
  const f = fixture(t);
  f.cell.threads = [{ id: thr, title: 'Scrolling topic', count: 2, retained: 2, beads: [] }];
  f.cell.messages = [
    { id: 'first', n: 1, threadId: thr, author: 'human', text: 'First', at: 1 },
    { id: 'queen', n: 2, threadId: thr, author: 'session', text: 'Question', at: 2, ack: { required: true, rev: 1, state: null } },
  ];
  f.ui.setAllTopics(f.cell.id, true);
  f.ui.openThreadFor(f.cell.id, thr, f.cell.threads[0]);
  const first = f.draw();
  const row = first.list.children.find(el => el.dataset.id === 'first');
  const queen = first.list.children.find(el => el.dataset.id === 'queen');
  f.cell.messages[1] = { ...f.cell.messages[1], ack: { required: true, rev: 2, state: null } };
  const next = f.draw();
  assert.equal(next.list, first.list);
  assert.equal(next.list.children.find(el => el.dataset.id === 'first'), row);
  const revised = next.list.children.find(el => el.dataset.id === 'queen');
  assert.notEqual(revised, queen);
  revised.querySelectorAll('button').find(b => b.dataset.focusKey === 'ack:queen:seen').fire('click');
  assert.equal(f.sent.at(-1).rev, 2);
});

test('topic details keep rename and every related bead reachable without replacing messages', async t => {
  const f = fixture(t);
  const { renderRelatedBeads } = await import('./conversation.js');
  const topic = { id: 'wide', title: 'A full topic title', retained: 1, beadId: 'hive-one' };
  f.cell.threads = [topic];
  f.cell.messages = [{ id: 'message', threadId: topic.id, author: 'human', text: 'Readable message', at: 1 }];
  f.ui.setAllTopics(f.cell.id, true);
  f.ui.openThreadFor(f.cell.id, topic.id);
  const out = f.draw(), message = out.list.firstChild;
  out.list.scrollTop = 150;
  const details = out.head.querySelector('details');
  assert.ok(details);
  assert.equal(details.open, undefined);
  assert.equal(details.querySelector('summary').textContent, 'Details');
  assert.match(details.textContent, /A full topic title/);
  out.related.ids = new Set(Array.from({ length: 35 }, (_, i) => `hive-${i}`));
  const located = [];
  renderRelatedBeads(out.related, id => {
    const chip = document.createElement('button');
    chip.textContent = id;
    chip.addEventListener('click', () => located.push(id));
    return chip;
  });
  assert.equal(out.related.el.querySelectorAll('button').length, 35);
  out.related.el.querySelectorAll('button').at(-1).fire('click', { stopPropagation() {} });
  assert.deepEqual(located, ['hive-34']);
  details.open = true;
  details.fire('toggle');
  assert.equal(f.draw().head.querySelector('details').attributes.open, '');
  details.fire('keydown', { key: 'Escape', stopPropagation() {} });
  assert.equal(details.open, false);
  assert.equal(document.activeElement, details.querySelector('summary'));
  details.querySelectorAll('button').find(b => b.textContent === 'Rename').fire('click', { stopPropagation() {} });
  assert.equal(f.draw().head.querySelector('input').value, topic.title);
  assert.equal(out.list.firstChild, message);
  assert.equal(out.list.scrollTop, 150);
  out.head.querySelectorAll('button').find(b => b.textContent === '← Topics').fire('click');
  assert.equal(f.ui.openThread(f.cell.id), null);
});

test('clicking the topic title starts the inline rename without selecting the topic', t => {
  const f = fixture(t);
  const topic = { id: 'named', title: 'Click to rename', retained: 1, beadId: 'hive-one' };
  f.cell.threads = [topic];
  f.cell.messages = [{ id: 'message', threadId: topic.id, author: 'human', text: 'Hi', at: 1 }];
  f.ui.setAllTopics(f.cell.id, true);
  f.ui.openThreadFor(f.cell.id, topic.id);
  const title = f.draw().head.querySelector('.hive-topic-name-btn');
  assert.equal(title.tagName, 'button');
  assert.equal(title.attributes.type, 'button');
  assert.equal(title.attributes['aria-label'], 'Rename topic: Click to rename');
  assert.equal(title.textContent, topic.title);
  let stopped = 0;
  title.fire('click', { stopPropagation() { stopped++; } });
  assert.equal(stopped, 1);
  const head = f.draw().head;
  assert.equal(head.querySelector('.hive-topic-name-btn'), null);
  assert.equal(head.querySelector('input').value, topic.title);
  head.querySelector('input').fire('keydown', { key: 'Escape', stopPropagation() {} });
  assert.ok(f.draw().head.querySelector('.hive-topic-name-btn'));
  f.cell.enabled = false;
  const disabled = f.draw().head;
  assert.equal(disabled.querySelector('.hive-topic-name-btn'), null);
  assert.equal(disabled.querySelector('.hive-topic-name').tagName, 'span');
});

for (const count of [0, 1, 3, 35]) test(`topic details expose all ${count} related beads`, async t => {
  fixture(t);
  const { renderRelatedBeads } = await import('./conversation.js');
  const related = { ids: new Set(Array.from({ length: count }, (_, i) => `hive-${i}`)), el: document.createElement('div') };
  renderRelatedBeads(related, id => { const chip = document.createElement('button'); chip.textContent = id; return chip; });
  assert.equal(related.el.querySelectorAll('button').length, count);
  if (!count) assert.match(related.el.textContent, /No related cells/);
});

const withdrawBtn = (root, label) => root.querySelectorAll('button').filter((b) => b.textContent === label);

test('Waiting for queen offers Withdraw on each row, sends it, and offers Undo for the withdrawn message', (t) => {
  const f = busyInbox(t);
  f.ui.setInboxView(f.cell.id, 'queen');
  let out = f.draw();
  const [row] = withdrawBtn(out.list, 'Withdraw');
  row.fire('click');
  assert.deepEqual(f.sent.at(-1), { type: 'hive-withdraw', cellId: f.cell.id, messageId: 'h2' });
  f.cell.messages = f.cell.messages.map((m) => (m.id === 'h2' ? { ...m, response: { required: true, answers: [], withdrawn: { by: 'aw:human', at: 1 } } } : m));
  f.cell.inbox.queen = { count: 1, ids: ['h1'], rev: 2 };
  f.replies.at(-1).onReply({ ok: true });
  out = f.draw();
  const [undo] = withdrawBtn(out.list, 'Undo');
  assert.ok(undo);
  assert.ok(out.list.textContent.includes('Withdrawn: h2'));
  undo.fire('click');
  assert.deepEqual(f.sent.at(-1), { type: 'hive-withdraw-undo', cellId: f.cell.id, messageId: 'h2' });
  f.replies.at(-1).onReply({ ok: true });
  assert.equal(withdrawBtn(f.draw().list, 'Undo').length, 0);
});

test('a message waiting for the queen has Withdraw in the conversation; withdrawn it shows a muted state with Undo', (t) => {
  const f = busyInbox(t);
  f.ui.setInboxView(f.cell.id, null);
  f.ui.openThreadFor(f.cell.id, thr, f.cell.threads[0]);
  const open = () => { f.cell.inbox.queen = { count: 2, ids: ['h1', 'h2'], rev: 1 }; return f.draw(); };
  let out = open();
  const inTopic = out.list.querySelectorAll('li').filter((li) => li.dataset?.id === 'h1');
  assert.equal(inTopic.length, 1);
  assert.equal(withdrawBtn(inTopic[0], 'Withdraw').length, 1);
  f.cell.messages = f.cell.messages.map((m) => (m.id === 'h1' ? { ...m, response: { required: true, answers: [], withdrawn: { by: 'aw:human', at: 1 } } } : m));
  out = open();
  const after = out.list.querySelectorAll('li').find((li) => li.dataset?.id === 'h1');
  assert.ok(after.textContent.includes('Withdrawn'));
  assert.equal(withdrawBtn(after, 'Undo').length, 1);
  assert.equal(withdrawBtn(after, 'Withdraw').length, 0);
});

test('a withdrawn message offers no Send to queen or Send again, and the list\'s Undo line goes once it is not withdrawn', (t) => {
  const f = busyInbox(t);
  const mark = (state) => { f.cell.messages = f.cell.messages.map((m) => (m.id === 'h2' ? { ...m, delivery: { state, attempts: [{ at: 1 }] }, response: { required: true, answers: [], ...(state === 'failed' || state === 'uncertain' ? { withdrawn: { by: 'aw:human', at: 1 } } : {}) } } : m)); };
  f.ui.openThreadFor(f.cell.id, thr, f.cell.threads[0]);
  for (const state of ['failed', 'uncertain']) {
    mark(state);
    const li = f.draw().list.querySelectorAll('li').find((x) => x.dataset?.id === 'h2');
    for (const label of ['Send to queen', 'Queen has it', 'Send again…']) assert.equal(withdrawBtn(li, label).length, 0, `${state} ${label}`);
    assert.equal(withdrawBtn(li, 'Undo').length, 1);
  }
  f.ui.setInboxView(f.cell.id, 'queen');
  f.ui.setForm(`withdrawn:${f.cell.id}`, { id: 'h2', text: 'h2' });
  f.cell.messages = f.cell.messages.map((m) => (m.id === 'h2' ? { ...m, response: { required: true, answers: [] } } : m));
  assert.ok(!f.draw().list.textContent.includes('Withdrawn: h2'));
});

for (const [name, patch, waiting] of [
  ['open human', {}, true],
  ['private queen', { audience: 'queen' }, false],
  ['no queen', { audience: 'route-repair', routeReason: 'no-queen' }, true],
  ['forwarded repair', { audience: 'route-repair', forwarded: true }, true],
  ['private repair', { audience: 'route-repair', routeReason: 'unavailable' }, false],
  ['answered and delivered', { state: 'answered', delivery: { state: 'delivered' } }, false],
  ['answer delivery failed', { state: 'answered', delivery: { state: 'failed' } }, true],
  ['answer delivery pending', { state: 'answered', delivery: { state: 'pending' } }, false],
  ['dismissed answer delivery', { state: 'resolved', answer: { author: 'human', text: 'Saved' }, delivery: { state: 'failed' }, resolution: { reason: 'dismissed', by: 'human', at: 1 } }, false],
  ['withdrawn', { state: 'withdrawn' }, false],
  ['resolved', { state: 'resolved' }, false],
]) test(`topic badge follows human request routing: ${name}`, t => {
  const f = nativeFixture(t);
  Object.assign(f.cell.requests[f.id], patch);
  const list = f.draw().list;
  assert.equal(descendants(list).some(el => el.attributes.class === 'hive-chip' && el.textContent === 'Request'), false);
  const badge = list.querySelector('.hive-unread');
  if (waiting) {
    assert.equal(badge?.textContent, '1');
    assert.match(list.querySelector('.hive-topic').attributes.class, /is-unread/);
    assert.match(badge.attributes.class, /is-human-wait/);
    assert.equal(badge.attributes['aria-label'], '1 request waiting for you');
  } else assert.equal(badge, null);
});

for (const state of ['answered', 'withdrawn']) test(`topic badge clears after request is ${state} and preserves unread count`, t => {
  const f = nativeFixture(t);
  const request = f.cell.requests[f.id];
  f.cell.requests.second = { ...request, id: 'second' };
  assert.equal(f.draw().list.querySelector('.hive-unread')?.textContent, '2');
  delete f.cell.requests.second;
  f.cell.messages.push({ id: 'unread', threadId: thr, author: 'session', sessionId: 'queen', role: 'queen', text: 'Please read', at: 2, n: 2, ack: { required: true, state: null, rev: 0 } });
  const both = f.draw().list.querySelectorAll('.hive-unread').map(b => [b.textContent, b.attributes.class, b.attributes['aria-label']]);
  assert.deepEqual(both, [['1', 'hive-unread', '1 unread'], ['1', 'hive-unread is-human-wait', '1 request waiting for you']]);
  Object.assign(request, { state, delivery: { state: 'delivered' } });
  assert.equal(f.draw().list.querySelectorAll('.hive-unread').length, 1);
  const badge = f.draw().list.querySelector('.hive-unread');
  assert.equal(badge.textContent, '1');
  assert.doesNotMatch(badge.attributes.class, /is-human-wait/);
  assert.equal(badge.attributes['aria-label'], '1 unread');
  f.cell.messages.pop();
  assert.equal(f.draw().list.querySelector('.hive-unread'), null);
});

test('Inbox drops answered or withdrawn request rows while delivery repair still waits', t => {
  const f = nativeFixture(t);
  f.ui.setInboxView(f.cell.id, 'human');
  const request = f.cell.requests[f.id];
  assert.match(f.draw().list.textContent, /API decision/);
  Object.assign(request, { state: 'answered', delivery: { state: 'failed' } });
  assert.match(f.draw().list.textContent, /API decision/);
  request.delivery.state = 'delivered';
  assert.doesNotMatch(f.draw().list.textContent, /API decision/);
  request.state = 'open';
  assert.match(f.draw().list.textContent, /API decision/);
  request.state = 'withdrawn';
  assert.doesNotMatch(f.draw().list.textContent, /API decision/);
});

test('topic request badges keep unread totals and stay scoped to the request topic', t => {
  const f = nativeFixture(t);
  f.cell.threads.push({ id: 'other', title: 'Other topic', beads: [], count: 0, retained: 0, lastAt: 1 });
  f.cell.messages.push(...[2, 3].map(n => ({ id: `unread-${n}`, threadId: thr, author: 'session', sessionId: 'queen', role: 'queen', text: 'Please read', at: n, n, ack: { required: true, state: null, rev: 0 } })));
  const badges = descendants(f.draw().list).filter(el => (el.attributes.class || '').split(' ').includes('hive-unread'));
  assert.deepEqual(badges.map(b => [b.textContent, b.attributes['aria-label']]), [['2', '2 unread'], ['1', '1 request waiting for you']]);
});

function orderedTopicsFixture(t) {
  const f = fixture(t);
  f.ui.setAllTopics(f.cell.id, true);
  const topics = [
    ['read-new', 20], ['unread-new', 40], ['needs-new', 60],
    ['read-old', 10], ['unread-old', 30], ['needs-old', 50],
  ];
  f.cell.threads = topics.map(([id, lastAt]) => ({ id, title: id, beads: [], count: 1, retained: 1, lastAt }));
  f.cell.messages = topics.filter(([id]) => !id.startsWith('read')).map(([id], i) => ({
    id: `m-${id}`, threadId: id, author: 'session', sessionId: 'queen', role: 'queen',
    text: id, at: i + 1, n: i + 1, ack: { required: true, state: null, rev: 0 },
  }));
  f.cell.requests = Object.fromEntries(['needs-new', 'needs-old'].map((id, i) => [id, {
    id, threadId: id, audience: 'human', state: 'open', title: id, body: 'Choose',
    createdAt: 2 - i, requesterSessionId: 'queen',
  }]));
  f.cell.inbox = {
    human: { count: 4, ids: f.cell.messages.map(m => m.id), rev: 1 },
    queen: { count: 0, ids: [], rev: 1 },
  };
  return f;
}

const topicTitlesIn = list => list.querySelectorAll('.hive-topic-title').map(el => el.textContent);

for (const view of ['topics', 'cell', 'global', 'cell-search', 'global-search']) test(`${view} tints unread topics and clears the tint when read`, async t => {
  const { globalInbox } = await import('./global-inbox.js');
  const f = orderedTopicsFixture(t);
  if (view !== 'topics') f.ui.setInboxView(f.cell.id, 'human');
  if (view.includes('search')) f.ui.setSearchQuery('unread', view.startsWith('cell') ? f.cell.id : undefined);
  const list = () => view.startsWith('global') ? globalInbox({
    hive: f.hive, ui: f.ui, graph: { sessions: [] }, api: {},
  }, [f.cell]).querySelector('.hive-global-inbox-list') : f.draw().list;
  const tinted = () => list().querySelectorAll('.is-unread').map(row => row.querySelector('.hive-topic-title').textContent);
  assert.ok(tinted().includes('unread-old'));
  assert.ok(!tinted().includes('read-old'));
  const message = f.cell.messages.find(m => m.threadId === 'unread-old');
  f.ui.noteAck(f.cell.id, message.id, { required: true, state: READ, rev: 1 });
  assert.ok(!tinted().includes('unread-old'));
  f.ui.noteAck(f.cell.id, message.id, { required: true, state: null, rev: 2 });
  assert.ok(tinted().includes('unread-old'));
});

test('Inbox comparator groups needs, unread and read, oldest activity first with stable ties', async () => {
  const { compareTopics } = await import('./topic-order.js');
  const entries = [
    { id: 'read', lastAt: 1 }, { id: 'unread', unreadCount: 2, lastAt: 2 },
    { id: 'needs-b', needsCount: 1, lastAt: 4 }, { id: 'needs-a', needsCount: 2, unreadCount: 3, lastAt: 4 },
  ];
  assert.deepEqual(entries.sort(compareTopics).map(t => t.id), ['needs-a', 'needs-b', 'unread', 'read']);
  assert.equal(compareTopics(entries[0], entries[0]), 0);
});

test('Topics lists newest activity first across waiting, unread and read topics', t => {
  const f = orderedTopicsFixture(t);
  assert.deepEqual(topicTitlesIn(f.draw().list), ['needs-new', 'needs-old', 'unread-new', 'unread-old', 'read-new', 'read-old']);
  f.cell.threads.find(topic => topic.id === 'read-old').lastAt = 70;
  assert.deepEqual(topicTitlesIn(f.draw().list), ['read-old', 'needs-new', 'needs-old', 'unread-new', 'unread-old', 'read-new']);
});

test('Topics keeps stable ties and opens the right topic after activity reorders the list', t => {
  const f = orderedTopicsFixture(t);
  f.cell.threads.find(topic => topic.id === 'read-old').lastAt = 60;
  assert.deepEqual(topicTitlesIn(f.draw().list).slice(0, 2), ['needs-new', 'read-old']);
  f.cell.threads.find(topic => topic.id === 'read-old').lastAt = 70;
  f.draw().list.querySelector('.hive-topic-btn').fire('click');
  assert.equal(f.ui.openThread(f.cell.id), 'read-old');
  f.cell.threads.find(topic => topic.id === 'read-new').lastAt = 80;
  f.draw();
  assert.equal(f.ui.openThread(f.cell.id), 'read-old');
});

for (const state of ['answered', 'withdrawn']) test(`Topics keeps activity order after a request is ${state} and messages are read`, t => {
  const f = orderedTopicsFixture(t);
  const expected = ['needs-new', 'needs-old', 'unread-new', 'unread-old', 'read-new', 'read-old'];
  Object.assign(f.cell.requests['needs-old'], { state, delivery: { state: 'delivered' } });
  assert.deepEqual(topicTitlesIn(f.draw().list), expected);
  const message = f.cell.messages.find(m => m.threadId === 'unread-old');
  f.ui.noteAck(f.cell.id, message.id, { required: true, state: { kind: 'seen' }, rev: 1 });
  assert.deepEqual(topicTitlesIn(f.draw().list), expected);
});

for (const view of ['cell', 'global', 'cell-search', 'global-search']) test(`${view} Inbox orders topics by last activity and reorders after requests settle`, async t => {
  const { globalInbox } = await import('./global-inbox.js');
  const f = orderedTopicsFixture(t);
  f.ui.setInboxView(f.cell.id, 'human');
  if (view.includes('search')) f.ui.setSearchQuery('e', view.startsWith('cell') ? f.cell.id : undefined);
  const list = () => view.startsWith('cell') ? f.draw().list : globalInbox({
    hive: f.hive, ui: f.ui, graph: { sessions: [] }, api: {},
  }, [f.cell]).querySelector('.hive-global-inbox-list');
  assert.deepEqual(topicTitlesIn(list()), ['needs-old', 'needs-new', 'unread-old', 'unread-new', ...(view.includes('search') ? ['read-old', 'read-new'] : [])]);
  f.cell.requests['needs-old'].state = 'withdrawn';
  assert.deepEqual(topicTitlesIn(list()), ['needs-new', 'unread-old', 'unread-new', 'needs-old', ...(view.includes('search') ? ['read-old', 'read-new'] : [])]);
});

test('scoped topic hint counts unread messages and requests waiting for you independently', t => {
  const f = orderedTopicsFixture(t);
  f.ui.setAllTopics(f.cell.id, false);
  f.cell.threads.forEach(topic => { topic.beadId = topic.id === 'read-old' ? 'hive-one' : 'hive-two'; topic.beads = [topic.beadId]; });
  f.cell.requests.extra = { ...f.cell.requests['needs-old'], id: 'extra' };
  f.cell.requests.hidden = { ...f.cell.requests['needs-old'], id: 'hidden', threadId: 'read-new', audience: 'queen' };
  const hint = () => f.draw().head.querySelectorAll('button').find(el => el.textContent.includes('in other topics'));
  assert.equal(hint().textContent, '4 unread and 3 waiting for you in other topics');
  f.cell.messages = [];
  f.cell.inbox.human = { count: 0, ids: [], rev: 2 };
  assert.equal(hint().textContent, '3 waiting for you in other topics');
  for (const request of Object.values(f.cell.requests)) request.state = 'withdrawn';
  assert.equal(hint(), undefined);
});

test('Show older topics merges loaded pages into the same order without changing the cursor', t => {
  const f = orderedTopicsFixture(t);
  f.cell.threadsTruncated = true;
  f.cell.threadsAfter = { id: 'read-old', at: 10 };
  const out = f.draw();
  out.list.querySelectorAll('button').find(el => el.textContent === 'Show older topics').fire('click');
  assert.deepEqual(f.sent.at(-1).after, f.cell.threadsAfter);
  f.replies.at(-1).onReply({ ok: true, threads: [
    { id: 'earlier', title: 'Earlier read topic', beads: [], count: 1, retained: 1, lastAt: 5 },
  ], more: false, after: null });
  assert.deepEqual(topicTitlesIn(f.draw().list), ['needs-new', 'needs-old', 'unread-new', 'unread-old', 'read-new', 'read-old', 'Earlier read topic']);
});

for (const view of ['cell', 'global']) test(`${view} Waiting for queen uses the same topic groups and last activity order`, async t => {
  const { globalInbox } = await import('./global-inbox.js');
  const f = orderedTopicsFixture(t);
  const questions = f.cell.threads.map((topic, i) => ({
    id: `h-${topic.id}`, threadId: topic.id, author: 'human', text: 'Question', at: i + 1,
    response: { required: true, answers: [] },
  }));
  f.cell.messages.push(...questions);
  f.cell.inbox.queen = { count: questions.length, ids: questions.map(m => m.id), rev: 1 };
  f.ui.setInboxView(f.cell.id, 'queen');
  f.ui.setGlobalInboxView('queen');
  const list = view === 'cell' ? f.draw().list : globalInbox({
    hive: f.hive, ui: f.ui, graph: { sessions: [] }, api: {},
  }, [f.cell]).querySelector('.hive-global-inbox-list');
  assert.deepEqual(topicTitlesIn(list), ['needs-old', 'needs-new', 'unread-old', 'unread-new', 'read-old', 'read-new']);
});

test('remote Inbox search orders topics by last activity even without loaded summaries', async t => {
  const { searchedInbox } = await import('./global-inbox.js');
  const f = fixture(t);
  const context = { hive: f.hive, ui: f.ui, graph: { sessions: [] } };
  const remote = { human: [
    { key: 'new', cellId: f.cell.id, threadId: 'new', title: 'Needle new', firstId: 'n', at: 1, lastAt: 30, count: 1, last: {} },
    { key: 'old', cellId: f.cell.id, threadId: 'old', title: 'Needle old', firstId: 'o', at: 2, lastAt: 20, count: 1, last: {} },
  ], queen: [] };
  const result = searchedInbox(context, [f.cell], 'needle', { remote });
  assert.deepEqual(result.lists.human.map(row => row.threadId), ['old', 'new']);
});


test('request conversation message renders its images exactly once inside the request card', async t => {
  const f = fixture(t);
  const attachments = [{ file: 'screen.png', alt: 'Settings preview' }];
  const r = { id: 'hreq_image', messageId: 'msg_image', title: 'Review settings', body: 'See screenshot.', audience: 'human', state: 'open', attachments };
  f.cell.requests = { [r.id]: r };
  f.cell.threads = [{ id: thr, title: r.title, count: 1, retained: 1, lastAt: 10 }];
  f.cell.messages = [{ id: r.messageId, requestId: r.id, attachments, author: 'session', sessionId: 'queen', text: r.title, threadId: thr, at: 10, n: 1 }];
  f.ui.setAllTopics(f.cell.id, true);
  f.draw();
  f.ui.openThreadFor(f.cell.id, thr, f.cell.threads[0]);
  const out = f.draw();
  const thumbs = descendants(out.list).filter(el => el.attributes['aria-label'] === 'Open Settings preview');
  assert.equal(thumbs.length, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.filter(frame => frame.type === 'hive-image').length, 1);
});

for (const query of ['Topic', 'hive-one', 'Topic m1']) test(`opening a topic preserves matching context for search ${query}`, t => {
  const f = topicFixture(t, ['m1', 'm2', 'm3']);
  f.ui.closeThread(f.cell.id);
  f.cell.threads[0].beadId = 'hive-one';
  f.ui.setSearchQuery(query);
  const topics = f.draw();
  assert.equal(topics.list.querySelectorAll('.hive-topic').length, 1);
  assert.match(topics.head.querySelector('.hive-inbox-search-status').textContent, /1 topic matches/);
  if (query === 'Topic') assert.equal(topics.list.querySelector('.hive-search-hit').textContent, 'Topic');
  topics.list.querySelector('.hive-topic-btn').fire('click');
  const out = f.draw();
  assert.equal(out.list.querySelectorAll('.hive-message').length, query === 'Topic m1' ? 1 : 4);
  assert.doesNotMatch(out.list.textContent, /No messages match/);
});

test('sending a filtered reply does not mark hidden newer messages read', t => {
  const f = topicFixture(t, ['m1', 'm2', 'm3']);
  f.ui.setSearchQuery('m1');
  const out = f.draw();
  assert.deepEqual(out.list.querySelectorAll('.hive-message').map(e => e.dataset.id), ['m1']);
  assert.equal(f.send(out).readThrough, null);
  f.replies.at(-1).onReply({ ok: true });
  assert.equal(f.ui.readMarks(f.cell.id).threads[thr], undefined);
});

test('filtered history keeps its bridge when no message after the gap matches', t => {
  const f = topicFixture(t, []);
  const old = { ...queen('old', 1, READ), text: 'needle in history' };
  f.ui.addHistory(f.cell.id, thr, f.hive.metaEpoch, { messages: [old], more: false, anchorN: 2 });
  f.ui.setSearchQuery('needle');
  const out = f.draw();
  assert.deepEqual(out.list.querySelectorAll('.hive-message').map(e => e.dataset.id), ['old']);
  const bridge = out.list.querySelectorAll('button').find(e => e.textContent === 'Load the messages in between');
  assert.ok(bridge);
  bridge.fire('click');
  assert.equal(f.sent.at(-1).type, 'hive-thread-history');
  assert.equal(f.sent.at(-1).before, 'm1');
});

test('per-cell request rows link to the topic for unread and decision positioning', t => {
  const f = fixture(t);
  const thread = { id: thr, title: 'Decision', beads: [], retained: 1, count: 1 };
  const r = { id: 'request-open', cellId: f.cell.id, threadId: thr, messageId: 'request-message', audience: 'human', state: 'open', title: 'Choose', body: 'Choose one', createdAt: 1 };
  f.cell.threads = [thread];
  f.cell.requests = { [r.id]: r };
  f.cell.inbox = { human: { ids: [], count: 0 }, queen: { ids: [], count: 0 } };
  f.ui.setInboxView(f.cell.id, 'human');
  const row = f.draw().list.querySelector('.hive-topic-btn');
  assert.deepEqual(parseHiveLink(row.attributes.href), { cellId: f.cell.id, threadId: thr, messageId: null });
});

test('resolved message links win over repeated scroll restoration after late layout', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  const thread = { id: thr, title: 'Decision', beads: [], retained: 10, count: 10 };
  const messages = range(1, 10);
  f.cell.threads = [thread];
  f.cell.messages = messages;
  f.ui.openDeepLink({ cellId: f.cell.id, thread, messageId: 'q7', messages, more: false, anchorN: 11 }, f.hive.metaEpoch);
  const out = f.draw();
  const view = laidOut(t, out);
  let shift = 0;
  Object.defineProperty(out.list, 'scrollHeight', { get: () => out.list.children.length * 100 + shift });
  out.list.children.forEach((item, i) => {
    item.getBoundingClientRect = () => ({ top: i * 100 + shift - view.top(), bottom: (i + 1) * 100 + shift - view.top(), width: 300 });
  });
  const root = { clientWidth: 800, querySelectorAll: selector => selector === '.hive-message' ? out.list.children.filter(item => item.dataset?.id) : [out.list] };
  restoreScroll(root);
  assert.equal(view.atTop('q7'), true);
  shift = 150;
  out.list.hiveRebuilt = true;
  restoreScroll(root);
  assert.equal(view.atTop('q7'), true);
  assert.equal(f.ui.linkedMessage(f.cell.id, thr).pending, false);
  assert.match(out.list.children.find(item => item.dataset?.id === 'q7').attributes.class, /is-link-target/);
  t.mock.timers.tick(2500);
  assert.equal(f.ui.linkedMessage(f.cell.id, thr).highlight, false);
  shift += 100;
  restoreScroll(root);
  assert.equal(view.atTop('q7'), true, 'alignment outlives the temporary highlight');
  assert.doesNotMatch(f.draw().list.children.find(item => item.dataset?.id === 'q7').attributes.class, /is-link-target/);
});

for (const kind of ['request', 'unread']) for (const inbox of ['cell', 'global']) for (const last of [false, true]) {
  test(`${inbox} inbox opens a ${kind} topic at its earliest waiting item${last ? ', the last message, with the view at the bottom' : ' and keeps it aligned'}`, async t => {
    const f = fixture(t);
    const messages = range(1, 10);
    const target = messages[last ? 9 : 6];
    const thread = { id: thr, title: 'Inbox topic', beads: [], retained: 10, count: 10, windowFrom: 'q1' };
    f.cell.threads = [thread];
    f.cell.messages = messages;
    if (kind === 'request') {
      target.requestId = 'request-inbox';
      f.cell.requests = { 'request-inbox': { id: 'request-inbox', cellId: f.cell.id, threadId: thr, messageId: target.id, audience: 'human', state: 'open', title: 'Choose', body: 'Choose one', createdAt: 1 } };
    } else target.ack = { required: true, state: null, rev: 0 };
    f.cell.inbox = { human: { ids: kind === 'unread' ? [target.id] : [], count: kind === 'unread' ? 1 : 0 }, queen: { ids: [], count: 0 } };
    f.ui.setInboxView(f.cell.id, 'human');
    let list;
    if (inbox === 'cell') list = f.draw().list;
    else {
      const { globalInbox } = await import('./global-inbox.js');
      f.ui.setGlobalInboxView('human');
      list = globalInbox({ hive: f.hive, graph: { sessions: [] }, ui: f.ui, ...f.ctx }, [f.cell]);
    }
    const href = list.querySelector('.hive-topic-btn').attributes.href;
    const link = parseHiveLink(href);
    if (link) {
      assert.deepEqual(link, { cellId: f.cell.id, threadId: thr, messageId: null });
      f.ui.openDeepLink({ ...link, thread, messages, more: false, anchorN: 11 }, f.hive.metaEpoch);
    } else list.querySelector('.hive-topic-btn').fire('click');
    const out = f.draw(), view = laidOut(t, out);
    let space = '', shift = 0;
    out.list.style.getPropertyValue = () => space;
    out.list.style.setProperty = (_k, value) => { space = value; };
    Object.defineProperty(out.list, 'scrollHeight', { get: () => out.list.children.length * 100 + shift + (parseFloat(space) || 0) });
    out.list.children.forEach((item, i) => {
      item.getBoundingClientRect = () => ({ top: i * 100 + shift - view.top(), bottom: (i + 1) * 100 + shift - view.top(), width: 300 });
    });
    const root = { clientWidth: 800, querySelectorAll: selector => selector === '.hive-message' ? out.list.children.filter(item => item.dataset?.id) : [out.list] };
    const placed = () => last ? out.list.children.find(item => item.dataset?.id === target.id).getBoundingClientRect().bottom === out.list.clientHeight : view.atTop(target.id);
    restoreScroll(root);
    assert.equal(placed(), true);
    assert.equal(f.ui.linkedMessage(f.cell.id, thr).messageId, target.id);
    assert.notEqual(f.ui.linkedMessage(f.cell.id, thr).highlight, false);
    shift = 180;
    out.list.hiveRebuilt = true;
    restoreScroll(root);
    assert.equal(placed(), true);
  });
}

test('following after a released reveal shows the newest message', t => {
  const f = fixture(t);
  const messages = range(1, 10), thread = { id: thr, title: 'Topic', retained: 10, count: 10 };
  f.cell.threads = [thread];
  f.cell.messages = messages;
  f.ui.openDeepLink({ cellId: f.cell.id, thread, messageId: 'q7', messages, more: false, anchorN: 11 }, f.hive.metaEpoch);
  const out = f.draw(), view = laidOut(t, out);
  Object.defineProperty(out.list, 'scrollHeight', { get: () => out.list.children.length * 100 });
  out.list.children.forEach((item, i) => {
    item.getBoundingClientRect = () => ({ top: i * 100 - view.top(), bottom: (i + 1) * 100 - view.top(), width: 300 });
  });
  const events = {};
  const root = { clientWidth: 800, querySelectorAll: selector => selector === '.hive-message' ? out.list.children.filter(item => item.dataset?.id) : [out.list], addEventListener(type, fn) { events[type] = fn; }, removeEventListener(type) { delete events[type]; } };
  restoreScroll(root);
  assert.equal(view.atTop('q7'), true);
  events.pointerdown({ type: 'pointerdown' });
  f.ui.followMessages(`${f.cell.id}:${thr}`);
  out.list.hiveRebuilt = true;
  restoreScroll(root);
  assert.equal(out.list.lastChild.getBoundingClientRect().bottom, 250);
});

test('approval cards show the pinned revision and changed version without adding answer gates', t => {
  const f = fixture(t);
  const subjectPin = { kind: 'document', url: 'https://example.com/design', revision: 'revision-7' };
  const r = { id: 'hreq_pin', title: 'Approve design', body: 'Review design', state: 'open', audience: 'human', kind: 'approval', revision: 1, routeRevision: 1, subjectPin, subjectObservation: { revision: 'revision-8' } };
  const draw = request => requestCard(request, { cell: f.cell, ui: f.ui, ctx: f.ctx });
  let card = draw(r);
  assert.match(card.textContent, /Requested version revision-7, now revision-8/);
  assert.equal(card.querySelector('a').attributes.href, subjectPin.url);
  assert.equal(card.querySelector('button').attributes.disabled, undefined);
  card = draw({ ...r, state: 'answered', answer: { author: 'human', text: 'Approved', subjectPin }, delivery: { state: 'delivered' } });
  assert.match(card.textContent, /Human answer was for revision-7, now revision-8/);
  assert.match(card.textContent, /Approved/);
  card = draw({ ...r, subjectObservation: { revision: 'revision-7' } });
  assert.match(card.textContent, /revision-7/);
  assert.doesNotMatch(card.textContent, /now revision/);
  card = draw({ ...r, subjectPin: { kind: 'document', path: 'docs/design.md', revision: 'revision-7' } });
  assert.match(card.textContent, /docs\/design.md/);
  assert.equal(card.querySelector('a'), null);
});

test('Details replacement captures scroll before removal and restores disclosure state per bead', t => {
  const f = fixture(t);
  Object.assign(f.hive, { cells: { [f.cell.id]: f.cell }, operations: [], launches: [], edges: [] });
  f.hive.beads[f.cell.rootBeadId] = { id: f.cell.rootBeadId, title: 'Root', status: 'open' };
  f.cell.bindings = [];
  let selected = 'hive-one';
  f.ui.selectedBeadId = () => selected;
  f.ui.beadDetail = () => ({});
  const style = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ overflowY: 'visible' });
  t.after(() => { globalThis.getComputedStyle = style; });
  const captured = [];
  const ctx = { hive: f.hive, graph: { sessions: [] }, ui: f.ui, api: {}, notices: [], busy: () => false, send() {}, notice() {}, beforeReplace: el => { captured.push([el, el.scrollTop]); captureScroll({ querySelectorAll: () => [el] }); } };
  const memory = new Map();
  let dock;
  const draw = () => {
    if (dock) capturePanelState(dock, memory);
    dock = cellPanels(ctx, f.cell).dock;
    restorePanelState(dock, memory);
    const details = dock.querySelector('.hive-details');
    Object.assign(details, { clientWidth: 300, scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 500 }) });
    restoreScroll({ querySelectorAll: () => [details] });
    return details;
  };
  const first = draw();
  first.scrollTop = 240;
  first.querySelector('details').open = true;
  const next = draw();
  assert.ok(captured.some(([el, top]) => el === first && top === 240));
  assert.equal(next.scrollTop, 240);
  assert.equal(next.querySelector('details').open, true);
  selected = 'hive-two';
  const other = draw();
  assert.equal(other.scrollTop, 0);
  assert.ok(!other.querySelector('details').open);
  selected = 'hive-one';
  const restored = draw();
  assert.equal(restored.scrollTop, 240);
  assert.equal(restored.querySelector('details').open, true);
  restored.querySelector('details').open = false;
  assert.equal(draw().querySelector('details').open, false);
});

for (const pane of ['details', 'conversation']) test(`${pane} restores text selection and unkeyed control focus keys after replacement`, t => {
  fixture(t);
  const originalGetSelection = globalThis.getSelection;
  t.after(() => { globalThis.getSelection = originalGetSelection; });
  const root = new Element('div');
  const build = key => {
    const panel = new Element('section');
    Object.assign(panel.dataset, { pane, scrollKey: key });
    const text = new Element('p'); text.textContent = 'Stable selected text';
    const summary = new Element('summary'); summary.textContent = 'Expand';
    panel.append(text, summary);
    return panel;
  };
  const first = build('one'); root.append(first);
  const selection = { isCollapsed: false, anchorNode: first.children[0], focusNode: first.children[0], anchorOffset: 0, focusOffset: 1,
    setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset) { Object.assign(this, { anchorNode, anchorOffset, focusNode, focusOffset }); } };
  globalThis.getSelection = () => selection;
  const memory = new Map();
  const range = capturePanelState(root, memory);
  const next = build('one'); root.replaceChildren(next);
  restorePanelState(root, memory, range);
  assert.equal(selection.anchorNode, next.children[0]);
  assert.equal(selection.focusOffset, 1);
  assert.equal(first.children[1].dataset.focusKey, next.children[1].dataset.focusKey);
  assert.ok(next.children[1].dataset.focusKey);
  const shifted = build('one');
  const prefix = new Element('p'); prefix.textContent = 'New live status';
  shifted.insertBefore(prefix, shifted.firstChild);
  root.replaceChildren(shifted);
  restorePanelState(root, memory, range);
  assert.equal(selection.anchorNode, shifted.children[1], 'inserted status must not clear unchanged selected text');
  const other = build('two'); root.replaceChildren(other);
  restorePanelState(root, memory, range);
  assert.equal(selection.anchorNode, shifted.children[1], 'a different bead or topic must not inherit selection');
});

for (const kind of ['focus', 'selection']) test(`retained ${kind} stays on its message when identical controls arrive above it`, t => {
  fixture(t);
  const original = { getSelection: globalThis.getSelection, CSS: globalThis.CSS };
  t.after(() => Object.assign(globalThis, original));
  globalThis.CSS = { escape: x => x };
  const root = new Element('div'), panel = new Element('section');
  Object.assign(panel.dataset, { pane: 'conversation', scrollKey: 'retained' });
  root.append(panel);
  const row = () => { const el = new Element('button'); el.textContent = 'Reply'; return el; };
  panel.append(row(), row());
  const retained = panel.children[1];
  retained.focus();
  const selection = { isCollapsed: false, anchorNode: retained, focusNode: retained, anchorOffset: 0, focusOffset: 1,
    setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset) { Object.assign(this, { anchorNode, anchorOffset, focusNode, focusOffset }); } };
  globalThis.getSelection = () => selection;
  const memory = new Map();
  const range = capturePanelState(root, memory), focus = captureFocus(root);
  panel.removeChild(panel.firstChild);
  panel.insertBefore(row(), retained);
  panel.insertBefore(row(), retained);
  restorePanelState(root, memory, range);
  root.querySelector = selector => descendants(root).find(el => selector === `[data-focus-key="${el.dataset.focusKey}"]`) || null;
  restoreFocus(root, focus);
  if (kind === 'focus') assert.equal(document.activeElement, retained);
  else assert.equal(selection.anchorNode, retained);
});

for (const state of ['failed', 'uncertain', 'pending']) test(`dismiss control accompanies ${state} answer retry and preserves answer in history`, t => {
  const f = fixture(t);
  const r = { id: 'hreq_dismiss', title: 'Decision', body: 'Choose', audience: 'human', state: 'answered', revision: 4, routeRevision: 2, answer: { author: 'human', text: 'Saved decision' }, delivery: { state } };
  f.cell.requests = { [r.id]: r };
  const sent = [], replies = [];
  const ctx = { busy: () => false, notice() {}, send: (frame, callbacks) => { sent.push(frame); replies.push(callbacks.onReply); } };
  const draw = () => requestCard(r, { cell: f.cell, ui: f.ui, ctx });
  const card = draw(), actions = card.querySelector('.hive-request-actions');
  assert.deepEqual(actions.querySelectorAll('button').map(b => b.textContent), ['Send answer again', 'Dismiss']);
  const dismiss = actions.querySelectorAll('button')[1];
  assert.equal(dismiss.dataset.focusFallback, `request-card:${r.id}`);
  dismiss.fire('click'); dismiss.fire('click');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'hive-request-dismiss');
  assert.equal(sent[0].revision, 4);
  assert.equal(sent[0].route_revision, 2);
  assert.ok(sent[0].receipt);
  assert.ok(draw().querySelector('.hive-request-actions').querySelectorAll('button').every(b => Object.hasOwn(b.attributes, 'disabled')));
  Object.assign(r, { state: 'resolved', resolution: { reason: 'dismissed', by: 'human', at: Date.now() } });
  replies[0]({ ok: true });
  assert.match(draw().textContent, /Saved decision/);
  assert.match(draw().textContent, /dismissed by human/);
  assert.equal(draw().querySelectorAll('button').length, 0);
  const list = requestList({ cell: f.cell, kind: 'needs', ui: f.ui, ctx });
  assert.equal(list.querySelectorAll('article').length, 0);
});

test('Details uses fetched evidence for closed items in retired hives', t => {
  const f = fixture(t);
  f.cell.bindings = [];
  Object.assign(f.hive, { cells: { [f.cell.id]: f.cell }, operations: [], launches: [], edges: [] });
  const bead = { id: f.cell.rootBeadId, title: 'Completed item', status: 'closed', kind: 'work' };
  f.hive.beads[bead.id] = bead;
  f.cell.retired = true;
  f.ui.selectedBeadId = () => bead.id;
  f.ui.beadDetail = () => ({ bead: { ...bead, evidence: [{ label: 'Delivered PR', url: 'https://github.com/example/repo/pull/12' }] } });
  const ctx = { hive: f.hive, graph: { sessions: [] }, ui: f.ui, api: {}, notices: [], busy: () => false, send() {}, notice() {} };
  const details = cellPanels(ctx, f.cell).dock.querySelector('.hive-details');
  const prs = details.querySelector('.hive-prs');
  assert.ok(prs);
  assert.match(prs.textContent, /#12.*Unknown/);
  assert.equal(prs.querySelector('a').attributes.href, 'https://github.com/example/repo/pull/12');
});

test('Schedules switches beside Topics and Inbox, suppresses the composer and opens a dedicated topic', t => {
  const f = fixture(t);
  f.cell.inbox = { human: { ids: [], count: 0 }, queen: { ids: [], count: 0 } };
  const schedule = { id: 'sched_test', threadId: 'thr_schedule', name: 'Check-in', days: [1], time: '09:00', timeZone: 'UTC', message: 'Review priorities.', enabled: true };
  f.cell.schedules = [schedule];
  const topic = { id: schedule.threadId, title: 'Scheduled: Check-in', scheduleId: schedule.id, beadId: null, count: 0, retained: 0 };
  f.cell.threads = [topic];
  const control = (node, name) => descendants(node).find(el => el.tagName === 'button' && el.textContent === name);
  control(f.draw().head, 'Schedules').fire('click');
  assert.equal(f.ui.inboxView(f.cell.id), 'schedules');
  let out = f.draw();
  assert.equal(out.textarea, null);
  assert.equal(out.composer, null);
  assert.match(out.list.textContent, /Check-in/);
  assert.ok(control(out.head, 'Topics'));
  control(out.list, 'Open topic').fire('click');
  assert.equal(f.ui.openThread(f.cell.id), topic.id);
  assert.equal(f.ui.inboxView(f.cell.id), null);
  assert.match(f.draw().head.textContent, /About: Schedule/);
  f.ui.closeThread(f.cell.id);
  f.ui.setInboxView(f.cell.id, 'schedules');
  out = f.draw();
  control(out.head, 'Topics').fire('click');
  assert.ok(f.draw().textarea);
});

test('forwarded rewrite leads the request card with a collapsed worker original', t => {
  const f = fixture(t);
  const r = { id: 'rewrite', title: 'Original title', body: 'Original body', state: 'open', audience: 'human', revision: 2, routeRevision: 2, requesterSessionId: 'worker', forwarded: { title: 'Plain title', body: 'Plain body' } };
  const card = requestCard(r, { cell: f.cell, ui: f.ui, ctx: f.ctx, graph: { sessions: [{ sessionId: 'worker', name: 'Builder' }] } });
  assert.equal(card.querySelector('h4').textContent, 'Plain title');
  const original = card.querySelector('details');
  assert.ok(original);
  assert.equal(original.getAttribute('open'), null);
  assert.equal(original.querySelector('summary').textContent, 'Original request from Builder');
  assert.match(original.textContent, /Original titleOriginal body/);
  const legacy = requestCard({ ...r, forwarded: { recommendation: 'Keep it' } }, { cell: f.cell, ui: f.ui, ctx: f.ctx });
  assert.equal(legacy.querySelector('h4').textContent, r.title);
  assert.equal(legacy.querySelector('details'), null);
});

test('a stale queen rewrite gives way to the current worker question and options', t => {
  const f = fixture(t);
  const r = { id: 'stale-rewrite', title: 'Current title', body: 'Current body', state: 'open', audience: 'human', revision: 3, contentRevision: 2, routeRevision: 2, forwarded: { title: 'Earlier title', body: 'Earlier body', contentRevision: 1 }, options: [{ id: 'new', label: 'Current option' }] };
  const card = requestCard(r, { cell: f.cell, ui: f.ui, ctx: f.ctx });
  assert.equal(card.querySelector('h4').textContent, r.title);
  assert.match(card.textContent, /Current body/);
  assert.match(card.textContent, /Current option/);
  assert.doesNotMatch(card.textContent, /Earlier/);
  assert.equal(card.querySelector('details'), null);
});

test('a title-only rewrite keeps the worker body outside the original disclosure', t => {
  const f = fixture(t);
  const r = { id: 'title-only', title: 'Original title', body: 'Current body', state: 'open', audience: 'human', revision: 2, contentRevision: 1, routeRevision: 2, forwarded: { title: 'Plain title', contentRevision: 1 } };
  const card = requestCard(r, { cell: f.cell, ui: f.ui, ctx: f.ctx });
  assert.match(card.textContent, /Current body/);
  const original = card.querySelector('details');
  assert.match(original.textContent, /Original title/);
  assert.doesNotMatch(original.textContent, /Current body/);
});

const openDecision = (messageId, patch = {}) => ({ id: `request-${messageId}`, messageId, threadId: thr, state: 'open', audience: 'human', ...patch });

for (const [name, requests, expected] of [
  ['older open decision', [openDecision('m1')], 'm1'],
  ['newer open decision', [openDecision('m3')], 'm2'],
  ['answered decision', [openDecision('m1', { state: 'answered' })], 'm2'],
  ['queen-only decision', [openDecision('m1', { audience: 'queen' })], 'm2'],
  ['other topic decision', [openDecision('m1', { threadId: 'other' })], 'm2'],
]) test(`topic start chooses the earliest unread or unanswered item: ${name}`, t => {
  const f = topicFixture(t, ['m2']);
  f.cell.requests = Object.fromEntries(requests.map(r => [r.id, r]));
  assert.equal(f.draw().list.dataset.startAt, expected);
});

test('an open decision outside the recent run loads history even when all messages are read', t => {
  const f = gapTopic(t);
  f.cell.requests = { decision: openDecision('q4') };
  f.cell.messages = range(61, 100).map(m => ({ ...m, ack: { required: true, state: READ, rev: 1 } }));
  f.cell.threads[0].waitingFrom = null;
  const out = f.open();
  assert.equal('startAt' in out.list.dataset, false);
  assert.ok(f.ask());
  f.ask().onReply({ ok: true, messages: range(1, 60).map(m => ({ ...m, ack: { required: true, state: READ, rev: 1 } })), more: false, anchorN: 61 });
  assert.equal(f.draw().list.dataset.startAt, 'q4');
});

test('reopening a topic from the list refreshes its start after all messages are acknowledged', t => {
  const f = topicFixture(t, ['m2']);
  laidOut(t, f.draw());
  f.ui.noteAck(f.cell.id, 'm2', { required: true, state: READ, rev: 1 });
  f.ui.closeThread(f.cell.id);
  openInboxRow(f);
  assert.equal(f.draw().list.dataset.startAt, '');
});

for (const audience of ['human', 'route-repair']) test(`unanswered ${audience} decision opens a fully read topic at the decision`, t => {
  const f = topicFixture(t, []);
  f.cell.requests = { decision: openDecision('m2', { audience, routeReason: 'no-queen' }) };
  assert.equal(f.draw().list.dataset.startAt, 'm2');
});

test('start selection resolves decisions only inside contiguous history and tolerates removed decision messages', () => {
  const window = range(61, 100);
  const args = { window, from: window[0], retained: 100, waiting: WAITING_51, decisions: ['q4'] };
  assert.deepEqual(startTarget(args), { before: q(61) });
  assert.deepEqual(startTarget({ ...args, page: { messages: range(1, 60), more: false, anchorN: 61 } }), { id: 'q4' });
  assert.deepEqual(startTarget({ ...args, decisions: ['removed'], page: { messages: range(1, 60), more: false, anchorN: 61 } }), { id: 'q51' });
  assert.deepEqual(startTarget({ ...args, waiting: null, decisions: ['removed'], page: { messages: range(1, 60), more: false, anchorN: 61 } }), { id: '' });
});

test('locally settled unread boundary still selects an older decision before later waiting messages', () => {
  assert.deepEqual(startTarget({ window: range(1, 100), from: q(1), retained: 100, waiting: { after: 50 }, decisions: ['q4'], waits: m => m.n > 50 }), { id: 'q4' });
});

for (const kind of ['unread', 'hidden decision', 'no visible waiting']) test(`filtered opening preserves search and skips ${kind}`, t => {
  const f = topicFixture(t, kind === 'no visible waiting' ? ['m1'] : ['m1', 'm2', 'm3']);
  f.cell.messages[0].text = 'Hidden update';
  f.cell.messages[2].text = 'Needle update';
  f.cell.messages[3].text = 'Needle later update';
  if (kind === 'hidden decision') f.cell.requests = { decision: openDecision('m1') };
  f.ui.setSearchQuery('Needle');
  const out = f.draw();
  assert.equal(f.ui.searchQuery(), 'Needle');
  assert.equal(out.list.dataset.startAt, kind === 'no visible waiting' ? '' : 'm2');
  assert.deepEqual(out.list.querySelectorAll('.hive-message').map(m => m.dataset.id), ['m2', 'm3']);
});

test('filtered opening loads earlier history before choosing its first matching waiting item', t => {
  const f = gapTopic(t);
  f.cell.requests = { decision: openDecision('q4') };
  f.cell.messages.forEach(m => { m.text = m.id === 'q70' || m.id === 'q80' ? 'Needle update' : 'Hidden update'; });
  f.ui.setSearchQuery('Needle');
  const out = f.open();
  assert.equal('startAt' in out.list.dataset, false);
  f.ask().onReply({ ok: true, messages: range(1, 60).map(m => ({ ...m, text: m.id === 'q55' ? 'Needle update' : 'Hidden update' })), more: false, anchorN: 61 });
  assert.equal(f.draw().list.dataset.startAt, 'q55');
});

test('topic reply hint follows text and open human decisions, ordered by creation', t => {
  const f = fixture(t);
  f.cell.threads = [{ id: 'topic', title: 'Topic', retained: 0 }];
  f.cell.requests = {
    later: { id: 'later', threadId: 'topic', audience: 'human', state: 'open', title: 'Later', createdAt: 20 },
    first: { id: 'first', threadId: 'topic', audience: 'human', state: 'open', title: 'Original', createdAt: 10, contentRevision: 1, forwarded: { title: 'Forwarded title', contentRevision: 1 } },
    private: { id: 'private', threadId: 'topic', audience: 'queen', state: 'open', title: 'Private', createdAt: 1 },
    other: { id: 'other', threadId: 'other', audience: 'human', state: 'open', title: 'Other topic', createdAt: 1 },
  };
  f.ui.setAllTopics(f.cell.id, true);
  f.ui.openThreadFor(f.cell.id, 'topic');
  let out = f.draw();
  let hint = out.composer.querySelector('.hive-topic-decision-hint');
  assert.ok(hint);
  const live = out.composer.querySelector('.hive-topic-decision-status');
  assert.ok(live);
  assert.equal(live.textContent, '');
  assert.equal(hint.hidden, true);
  out.textarea.value = '  '; out.textarea.fire('input');
  assert.equal(hint.hidden, true);
  out.textarea.value = 'An answer'; out.textarea.fire('input');
  assert.equal(hint.hidden, false);
  assert.match(live.textContent, /Forwarded title/);
  out = f.draw();
  assert.equal(out.composer.querySelector('.hive-topic-decision-status'), live);
  hint = out.composer.querySelector('.hive-topic-decision-hint');
  assert.match(hint.textContent, /"Forwarded title" \(\+1 more\)/);
  assert.equal(live.getAttribute('role'), 'status');
  assert.equal(live.getAttribute('aria-live'), 'polite');
  out.textarea.value = ''; out.textarea.fire('input');
  assert.equal(hint.hidden, true);
  assert.equal(live.textContent, '');
  out.textarea.value = 'Message'; out.textarea.fire('input');
  f.cell.requests.first.state = 'answered'; f.cell.requests.later.state = 'withdrawn';
  out = f.draw(); hint = out.composer.querySelector('.hive-topic-decision-hint');
  assert.equal(hint.hidden, true);
  assert.equal(live.textContent, '');
});

function inlineFixture(t) {
  const f = fixture(t);
  const thread = { id: thr, title: 'Topic', beadId: null, beads: [], count: 3, retained: 3, lastAt: 30, windowFrom: 'q1' };
  f.cell.threads = [thread];
  f.cell.messages = [queen('q1', 10, READ), queen('q2', 20, null), queen('q3', 30, READ)];
  f.ui.setAllTopics(f.cell.id, true);
  f.ui.openThreadFor(f.cell.id, thr, thread);
  const notices = [];
  f.ctx.notice = (text, opts) => notices.push({ text, opts });
  const calls = { follow: 0, hold: [] };
  const follow = f.ui.followMessages.bind(f.ui);
  f.ui.followMessages = (...args) => { calls.follow++; return follow(...args); };
  const hold = f.ui.holdMessages.bind(f.ui);
  f.ui.holdMessages = (key) => { calls.hold.push(key); return hold(key); };
  const key = `${f.cell.id}:${thr}`;
  const rows = out => out.list.children.filter(el => el instanceof Element);
  const replyButton = (out, id) => rows(out).find(el => el.dataset.id === id).querySelectorAll('button').find(b => b.textContent === 'Reply');
  const inline = out => rows(out).filter(el => (el.attributes.class || '').split(' ').includes('hive-inline-reply'));
  const buttons = (el, label) => el.querySelectorAll('button').find(b => b.textContent === label);
  return { f, key, notices, calls, rows, replyButton, inline, buttons };
}

test('Reply opens one composer directly under that message and leaves the bottom composer alone', (t) => {
  const { f, rows, replyButton, inline } = inlineFixture(t);
  let out = f.draw();
  out.textarea.value = 'bottom draft'; out.textarea.fire('input');
  replyButton(out, 'q2').fire('click');
  out = f.draw();
  const list = rows(out);
  const at = list.findIndex(el => el.dataset.id === 'q2');
  assert.equal(inline(out).length, 1);
  assert.equal(list[at + 1], inline(out)[0]);
  assert.equal(replyButton(out, 'q2').attributes['aria-expanded'], 'true');
  assert.equal(out.textarea.value, 'bottom draft');
  assert.ok(!out.composer.textContent.includes('Replying to'));
  replyButton(out, 'q1').fire('click');
  out = f.draw();
  assert.equal(inline(out).length, 1);
  const moved = rows(out);
  assert.equal(moved[moved.findIndex(el => el.dataset.id === 'q1') + 1], inline(out)[0]);
});

test('an inline reply sends through the topic send path without following the newest message', (t) => {
  const { f, key, notices, calls, rows, replyButton, inline, buttons } = inlineFixture(t);
  replyButton(f.draw(), 'q2').fire('click');
  let out = f.draw();
  const box = inline(out)[0];
  const input = box.querySelector('textarea');
  input.value = 'Inline answer'; input.fire('input');
  buttons(box, 'Send reply').fire('click');
  const frame = f.sent.at(-1);
  assert.deepEqual(frame, { type: 'hive-send', images: [], cellId: f.cell.id, threadId: thr, text: 'Inline answer', replyTo: 'q2', ackRev: 0, readThrough: null });
  f.replies.at(-1).onReply({ ok: true, messageId: 'h9', threadId: thr, delivery: { state: 'delivered' } });
  assert.equal(calls.follow, 0);
  assert.deepEqual(calls.hold, [key]);
  out = f.draw();
  assert.equal(inline(out).length, 0);
  assert.equal(f.ui.draftFor(`${key}:inline`), '');
  assert.deepEqual(notices, [], 'a sent reply raises no toast');
  const sentRow = () => rows(f.draw()).find(el => (el.attributes.class || '').split(' ').includes('hive-inline-sent'));
  const list = rows(out);
  const confirmation = list[list.findIndex(el => el.dataset.id === 'q2') + 1];
  assert.match(confirmation.attributes.class, /hive-inline-sent/);
  assert.equal(confirmation.dataset.replyTo, 'q2');
  assert.equal(confirmation.attributes.role, 'status');
  assert.match(confirmation.textContent, /^Reply sent\./);
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  globalThis.window = { location: { hash: '' } };
  buttons(confirmation, 'Show reply').fire('click');
  assert.equal(globalThis.window.location.hash, hiveLink(f.cell.id, thr, 'h9'));
  assert.equal(sentRow(), undefined, 'showing the reply clears the confirmation');
});

test('an inline reply confirmation sits under the answered message and goes when another reply opens', (t) => {
  const { f, notices, rows, replyButton, inline, buttons } = inlineFixture(t);
  replyButton(f.draw(), 'q2').fire('click');
  const box = inline(f.draw())[0];
  const input = box.querySelector('textarea');
  input.value = 'Inline answer'; input.fire('input');
  buttons(box, 'Send reply').fire('click');
  f.replies.at(-1).onReply({ ok: true, messageId: 'h9', threadId: thr, delivery: { state: 'delivered' } });
  const sent = out => rows(out).filter(el => (el.attributes.class || '').split(' ').includes('hive-inline-sent'));
  let out = f.draw();
  const list = rows(out);
  assert.equal(sent(out).length, 1);
  assert.equal(list[list.findIndex(el => el.dataset.id === 'q2') + 1], sent(out)[0]);
  replyButton(out, 'q1').fire('click');
  out = f.draw();
  assert.equal(sent(out).length, 0);
  assert.equal(inline(out).length, 1);
  assert.deepEqual(notices, []);
});

test('an inline reply that was saved but not delivered keeps its error toast and shows no confirmation', (t) => {
  const { f, notices, rows, replyButton, inline, buttons } = inlineFixture(t);
  replyButton(f.draw(), 'q2').fire('click');
  const box = inline(f.draw())[0];
  const input = box.querySelector('textarea');
  input.value = 'Inline answer'; input.fire('input');
  buttons(box, 'Send reply').fire('click');
  f.replies.at(-1).onReply({ ok: true, messageId: 'h9', threadId: thr, delivery: { state: 'failed', error: 'Queen offline' } });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].text, 'Saved, but not delivered: Queen offline.');
  assert.equal(notices[0].opts.severity, 'error');
  assert.deepEqual(notices[0].opts.actions.map(a => a.label), ['Show reply']);
  assert.equal(rows(f.draw()).filter(el => (el.attributes.class || '').split(' ').includes('hive-inline-sent')).length, 0);
});

test('an inline reply that fails keeps its error toast and shows no confirmation', (t) => {
  const { f, notices, rows, replyButton, inline, buttons } = inlineFixture(t);
  replyButton(f.draw(), 'q2').fire('click');
  const box = inline(f.draw())[0];
  const input = box.querySelector('textarea');
  input.value = 'Inline answer'; input.fire('input');
  buttons(box, 'Send reply').fire('click');
  f.replies.at(-1).onReply({ ok: false, error: 'Topic closed.' });
  assert.deepEqual(notices.map(n => [n.text, n.opts.severity]), [['Topic closed.', 'error']]);
  assert.equal(rows(f.draw()).filter(el => (el.attributes.class || '').split(' ').includes('hive-inline-sent')).length, 0);
});

test('an inline reply attaches pasted, dropped and picked files and sends them with the reply', async (t) => {
  const { f, replyButton, inline, buttons } = inlineFixture(t);
  replyButton(f.draw(), 'q2').fire('click');
  let box = inline(f.draw())[0];
  const send = buttons(box, 'Send reply');
  const attach = buttons(box, 'Attach files');
  assert.ok(attach);
  assert.equal(attach.parentElement.parentElement, send.parentElement);
  assert.ok(box.querySelector('.hive-image-panel'));
  let finish;
  const slow = { name: 'shot.png', type: 'image/png', size: 1, arrayBuffer: () => new Promise((r) => { finish = r; }) };
  const input = box.querySelector('textarea');
  input.value = 'See screenshot'; input.fire('input');
  input.fire('paste', { clipboardData: { files: [slow] } });
  assert.equal(send.disabled, true);
  buttons(box, 'Send reply').fire('click');
  assert.equal(f.sent.length, 0);
  finish(new Uint8Array([1, 2]).buffer);
  await new Promise((r) => setImmediate(r));
  assert.equal(send.disabled, false);
  const log = Object.assign(new Blob(['line'], { type: 'text/plain' }), { name: 'run.log' });
  box.fire('drop', { dataTransfer: { types: ['Files'], files: [log] } });
  await new Promise((r) => setImmediate(r));
  box = inline(f.draw())[0];
  const picker = box.querySelectorAll('input').find(el => el.attributes.type === 'file');
  picker.files = [Object.assign(new Blob(['{}'], { type: 'application/json' }), { name: 'state.json' })];
  picker.fire('change');
  await new Promise((r) => setImmediate(r));
  box = inline(f.draw())[0];
  assert.equal(box.querySelectorAll('.hive-image-panel').length, 1);
  assert.equal(box.querySelector('.hive-image-tray').children.length, 3);
  buttons(box, 'Send reply').fire('click');
  const frame = f.sent.at(-1);
  assert.equal(frame.replyTo, 'q2');
  assert.equal(frame.threadId, thr);
  assert.deepEqual(frame.images.map(i => [i.mime, i.alt]), [['image/png', 'shot.png'], ['text/plain', 'run.log'], ['application/json', 'state.json']]);
  f.replies.at(-1).onReply({ ok: true, messageId: 'h9', threadId: thr, delivery: { state: 'delivered' } });
  replyButton(f.draw(), 'q2').fire('click');
  box = inline(f.draw())[0];
  assert.equal(box.querySelector('.hive-image-tray').hidden, true);
  assert.equal(box.querySelector('.hive-image-tray').children.length, 0);
});

test('an inline reply warns that its text is a message, not an answer, while the topic has an open decision', (t) => {
  const { f, replyButton, inline } = inlineFixture(t);
  f.cell.requests = { r1: { id: 'r1', threadId: thr, audience: 'human', state: 'open', title: 'Pick a dataset', createdAt: 5 } };
  replyButton(f.draw(), 'q2').fire('click');
  let out = f.draw();
  const input = inline(out)[0].querySelector('textarea');
  let hint = inline(out)[0].querySelector('.hive-topic-decision-hint');
  assert.equal(hint.hidden, true);
  input.value = 'My answer'; input.fire('input');
  assert.equal(hint.hidden, false);
  assert.match(hint.textContent, /"Pick a dataset".*sent as a message, not an answer/);
  out = f.draw();
  hint = inline(out)[0].querySelector('.hive-topic-decision-hint');
  assert.equal(hint.hidden, false);
  f.cell.requests = {};
  out = f.draw();
  assert.equal(inline(out)[0].querySelector('.hive-topic-decision-hint'), null);
});

test('a failed inline reply keeps its text and stays open', (t) => {
  const { f, replyButton, inline, buttons, notices } = inlineFixture(t);
  replyButton(f.draw(), 'q2').fire('click');
  const box = inline(f.draw())[0];
  const input = box.querySelector('textarea');
  input.value = 'Try again'; input.fire('input');
  buttons(box, 'Send reply').fire('click');
  f.replies.at(-1).onReply({ ok: false, error: 'offline' });
  const out = f.draw();
  assert.equal(inline(out).length, 1);
  assert.equal(inline(out)[0].querySelector('textarea').value, 'Try again');
  assert.equal(notices.at(-1).opts.severity, 'error');
});

test('Escape and Cancel close the inline reply and keep its draft for reopening', (t) => {
  const { f, replyButton, inline, buttons } = inlineFixture(t);
  replyButton(f.draw(), 'q2').fire('click');
  let out = f.draw();
  const input = inline(out)[0].querySelector('textarea');
  input.value = 'Half written'; input.fire('input');
  out = f.draw();
  assert.equal(inline(out)[0].querySelector('textarea'), input);
  assert.equal(input.value, 'Half written');
  input.fire('keydown', { key: 'Escape', stopPropagation() {} });
  out = f.draw();
  assert.equal(inline(out).length, 0);
  replyButton(out, 'q2').fire('click');
  out = f.draw();
  assert.equal(inline(out)[0].querySelector('textarea').value, 'Half written');
  buttons(inline(out)[0], 'Cancel').fire('click', { stopPropagation() {} });
  assert.equal(inline(f.draw()).length, 0);
});

test('the bottom topic composer still sends a plain message and follows the newest', (t) => {
  const { f, calls, replyButton } = inlineFixture(t);
  replyButton(f.draw(), 'q2').fire('click');
  const sent = f.send(f.draw());
  assert.equal(sent.replyTo, null);
  assert.equal(sent.readThrough, 'q3');
  assert.deepEqual(sent.images, []);
  f.replies.at(-1).onReply({ ok: true, messageId: 'h9', threadId: thr });
  assert.equal(calls.follow, 1);
  assert.equal(calls.hold.length, 0);
});

test('Reply in the single stream still targets the bottom composer', (t) => {
  const f = fixture(t);
  f.cell.threads = undefined;
  f.cell.messages = [{ id: 's1', author: 'session', text: 'Stream message', at: 10 }];
  let out = f.draw();
  out.list.querySelectorAll('button').find(b => b.textContent === 'Reply').fire('click');
  out = f.draw();
  assert.ok(out.composer.textContent.includes('Replying to: Stream message'));
  assert.equal(f.send(out).replyTo, 's1');
});

for (const order of ['message-before-response', 'response-before-message']) {
  test(`an inline reply to the last message keeps it in view when the ${order.replace(/-/g, ' ')}`, (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { f, replyButton, inline, buttons } = inlineFixture(t);
    const css = globalThis.CSS;
    globalThis.CSS = { escape: (x) => x };
    globalThis.document.visibilityState = 'visible';
    t.after(() => { globalThis.CSS = css; });
    let top = 0, list = null;
    const height = el => el.dataset?.id === 'h9' ? 400 : 100;
    const root = el => ({ querySelectorAll: () => [el] });
    f.ctx.beforeReplace = el => captureScroll(root(el));
    const lay = (out) => {
      list = out.list;
      if (!list.hiveLaidOut) {
        list.hiveLaidOut = true;
        Object.assign(list.dataset, { scrollKey: out.scrollKey, scrollFollow: '' });
        Object.assign(list, { isConnected: true, clientWidth: 300, clientHeight: 250, getBoundingClientRect: () => ({ top: 0, bottom: 250 }) });
        Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => list.children.reduce((sum, el) => sum + height(el), 0) });
        Object.defineProperty(list, 'scrollTop', { configurable: true, get: () => top, set: (n) => { top = Math.max(0, Math.min(n, list.scrollHeight - list.clientHeight)); } });
      }
      list.children.forEach((item) => {
        if (item instanceof Element) item.getBoundingClientRect = () => { const at = list.children.slice(0, list.children.indexOf(item)).reduce((sum, el) => sum + height(el), 0); return { top: at - top, bottom: at + height(item) - top }; };
      });
      restoreScroll(root(list));
      return out;
    };
    const q3Top = () => list.children.find(el => el.dataset.id === 'q3').getBoundingClientRect().top;
    f.ui.followMessages(`${f.cell.id}:${thr}`);
    lay(f.draw());
    assert.equal(top, list.scrollHeight - list.clientHeight, 'the topic opens following its newest message');
    replyButton(f.draw(), 'q3').fire('click');
    lay(f.draw());
    const box = inline({ list })[0];
    const input = box.querySelector('textarea');
    input.value = 'A long reply'; input.fire('input');
    buttons(box, 'Send reply').fire('click');
    const kept = q3Top();
    const arrive = () => {
      f.cell.messages.push({ id: 'h9', author: 'human', text: 'A long reply', at: 40, n: 40, threadId: thr, replyTo: 'q3' });
      lay(f.draw());
      assert.ok(q3Top() >= 0 && q3Top() < 250, 'the replied-to message stays in view');
    };
    const respond = () => {
      f.replies.at(-1).onReply({ ok: true, messageId: 'h9', threadId: thr });
      lay(f.draw());
      assert.ok(q3Top() >= 0 && q3Top() < 250, 'the replied-to message stays in view');
    };
    if (order === 'message-before-response') { arrive(); respond(); } else { respond(); arrive(); }
    assert.ok(q3Top() >= kept && q3Top() < 250, 'the view never moved past the replied-to message');
    assert.equal(inline({ list }).length, 0);
    list.events.wheel?.forEach(fn => fn({ deltaY: 10 }));
    top = list.scrollHeight - list.clientHeight;
    list.fire('scroll');
    f.cell.messages.push({ id: 'h10', author: 'human', text: 'Later', at: 50, n: 50, threadId: thr });
    lay(f.draw());
    assert.equal(top, list.scrollHeight - list.clientHeight, 'scrolling back to the bottom follows again');
    t.mock.timers.runAll();
  });
}

function chainFixture(t) {
  const x = inlineFixture(t);
  x.f.cell.messages.push(
    { id: 'h1', author: 'human', text: 'First reply', at: 32, n: 32, threadId: thr, replyTo: 'q1' },
    { id: 'h2', author: 'human', text: 'Reply to the reply', at: 34, n: 34, threadId: thr, replyTo: 'h1' },
  );
  x.f.cell.threads[0].count = x.f.cell.threads[0].retained = 5;
  const quote = (out, id) => x.rows(out).find(el => el.dataset.id === id).querySelector('.hive-quote-jump');
  return { ...x, quote };
}

test('a reply quote jumps up the chain to each loaded original and highlights it', (t) => {
  const { f, key, calls, quote, rows } = chainFixture(t);
  let out = f.draw();
  assert.match(quote(out, 'h2').textContent, /↪ First reply/);
  quote(out, 'h2').fire('click', { stopPropagation() {} });
  assert.equal(f.ui.linkedMessage(f.cell.id, thr).messageId, 'h1');
  assert.deepEqual(calls.hold, [key]);
  assert.equal(f.sent.filter(m => m.type === 'hive-deep-link').length, 0);
  out = f.draw();
  assert.match(rows(out).find(el => el.dataset.id === 'h1').attributes.class, /is-link-target/);
  quote(out, 'h1').fire('click', { stopPropagation() {} });
  assert.equal(f.ui.linkedMessage(f.cell.id, thr).messageId, 'q1');
  assert.match(rows(f.draw()).find(el => el.dataset.id === 'q1').attributes.class, /is-link-target/);
});

test('a reply quote to a message that is not loaded fetches it around the original', (t) => {
  const { f, quote, rows } = chainFixture(t);
  f.cell.messages.push({ id: 'h3', author: 'human', text: 'Reply to history', at: 36, n: 36, threadId: thr, replyTo: 'old' });
  const out = f.draw();
  assert.match(quote(out, 'h3').textContent, /An earlier message/);
  quote(out, 'h3').fire('click', { stopPropagation() {} });
  const ask = f.sent.at(-1);
  assert.deepEqual(ask, { type: 'hive-deep-link', cellId: f.cell.id, threadId: thr, messageId: 'old' });
  const old = { id: 'old', author: 'session', text: 'From history', at: 1, n: 1, threadId: thr };
  f.replies.at(-1).onReply({ ok: true, cellId: f.cell.id, thread: f.cell.threads[0], messageId: 'old', messages: [old, ...f.cell.messages], more: false, anchorN: 37 });
  assert.equal(f.ui.openThread(f.cell.id), thr);
  assert.equal(f.ui.linkedMessage(f.cell.id, thr).messageId, 'old');
  assert.match(rows(f.draw()).find(el => el.dataset.id === 'old').attributes.class, /is-link-target/);
});

test('a fetched original hidden by the search clears the search so it shows', (t) => {
  const { f, quote, rows } = chainFixture(t);
  f.cell.messages.push({ id: 'h3', author: 'human', text: 'Reply to history', at: 36, n: 36, threadId: thr, replyTo: 'old' });
  f.ui.setSearchQuery('Reply to history');
  quote(f.draw(), 'h3').fire('click', { stopPropagation() {} });
  const old = { id: 'old', author: 'session', text: 'From history', at: 1, n: 1, threadId: thr };
  f.replies.at(-1).onReply({ ok: true, cellId: f.cell.id, thread: f.cell.threads[0], messageId: 'old', messages: [old, ...f.cell.messages], more: false, anchorN: 37 });
  assert.equal(f.ui.searchQuery(), '');
  assert.match(rows(f.draw()).find(el => el.dataset.id === 'old').attributes.class, /is-link-target/);
});

test('a fetched original that matches the search keeps the search', (t) => {
  const { f, quote, rows } = chainFixture(t);
  f.cell.messages.push({ id: 'h3', author: 'human', text: 'history reply', at: 36, n: 36, threadId: thr, replyTo: 'old' });
  f.ui.setSearchQuery('history');
  quote(f.draw(), 'h3').fire('click', { stopPropagation() {} });
  const old = { id: 'old', author: 'session', text: 'From history', at: 1, n: 1, threadId: thr };
  f.replies.at(-1).onReply({ ok: true, cellId: f.cell.id, thread: f.cell.threads[0], messageId: 'old', messages: [old, ...f.cell.messages], more: false, anchorN: 37 });
  assert.equal(f.ui.searchQuery(), 'history');
  assert.match(rows(f.draw()).find(el => el.dataset.id === 'old').attributes.class, /is-link-target/);
});

test('a reply quote to a removed message says so and keeps the topic open', (t) => {
  const { f, notices, quote } = chainFixture(t);
  f.cell.messages.push({ id: 'h3', author: 'human', text: 'Reply to removed', at: 36, n: 36, threadId: thr, replyTo: 'gone' });
  quote(f.draw(), 'h3').fire('click', { stopPropagation() {} });
  f.replies.at(-1).onReply({ ok: true, cellId: f.cell.id, notice: 'That topic or message is unavailable. Showing the hive.' });
  assert.equal(f.ui.openThread(f.cell.id), thr);
  assert.equal(f.ui.linkedMessage(f.cell.id, thr), null);
  assert.match(notices.at(-1).text, /no longer available/);
});

test('a reply quote in the single stream stays plain text', (t) => {
  const f = fixture(t);
  f.cell.threads = undefined;
  f.cell.messages = [{ id: 's1', author: 'session', text: 'Original', at: 10 }, { id: 's2', author: 'human', text: 'Answer', at: 20, replyTo: 's1' }];
  const out = f.draw();
  assert.equal(out.list.querySelector('.hive-quote-jump'), null);
  assert.match(out.list.querySelector('.hive-quote').textContent, /↪ Original/);
});

test('a late message send shows a waiting note in the composer, then clears the draft when it lands', (t) => {
  const f = fixture(t);
  const notices = [];
  f.ctx.notice = (text, opts) => notices.push({ text, ...opts });
  f.send(f.draw());
  f.replies.at(-1).onReply({ ok: false, timeout: true, error: 'No reply from the server yet. The action may still complete; check before repeating it.' });
  let out = f.draw();
  assert.match(out.composer.querySelector('.hive-composer-status').textContent, /has not replied yet/);
  assert.equal(out.textarea.value, 'Hello queen', 'the draft is kept while the reply is late');
  const button = out.composer.querySelector('.hive-btn-primary');
  assert.ok(Object.hasOwn(button.attributes, 'disabled'), 'a late send cannot be posted twice');
  assert.equal(button.textContent, 'Sending…');
  const count = f.sent.length;
  button.fire('click');
  assert.equal(f.sent.length, count);
  f.replies.at(-1).onLateReply({ ok: true, threadId: 'thr_late', delivery: { state: 'pending' } });
  out = f.draw();
  assert.equal(out.composer.querySelector('.hive-composer-status'), null);
  assert.equal(out.textarea.value, '');
  assert.ok(!Object.hasOwn(out.composer.querySelector('.hive-btn-primary').attributes, 'disabled'));
  assert.deepEqual(notices, [], 'the pending card, not the composer, reports a late outcome');
});

test('a failed message send keeps the draft and shows the error in the composer until it is sent again', (t) => {
  const f = fixture(t);
  f.send(f.draw());
  f.replies.at(-1).onReply({ ok: false, error: 'This hive is off.' });
  let out = f.draw();
  const status = out.composer.querySelector('.hive-composer-status');
  assert.equal(status.attributes.role, 'alert');
  assert.match(status.textContent, /Not sent: This hive is off\. Your draft is kept/);
  assert.equal(out.textarea.value, 'Hello queen');
  out.composer.querySelector('.hive-btn-primary').fire('click');
  assert.equal(f.draw().composer.querySelector('.hive-composer-status'), null, 'sending again clears the error');
  f.replies.at(-1).onReply({ ok: true, threadId: 'thr_ok' });
  assert.equal(f.draw().composer.querySelector('.hive-composer-status'), null);
});

test('a request answer shows in place: chosen option while sending, error to retry, waiting while late', (t) => {
  const f = fixture(t);
  const r = { id: 'hreq_inplace', title: 'Decision', body: 'Choose', audience: 'human', state: 'open', revision: 1, routeRevision: 1, options: [{ id: 'a', label: 'A (Recommended)' }, { id: 'b', label: 'B' }] };
  f.cell.requests = { [r.id]: r };
  const sent = [], callbacks = [], notices = [];
  let pending = false;
  const ctx = { busy: () => pending, notice: (text, opts) => notices.push({ text, ...opts }), send: (frame, cb) => { sent.push(frame); callbacks.push(cb); pending = true; } };
  const draw = () => requestCard(r, { cell: f.cell, ui: f.ui, ctx });
  draw().querySelectorAll('.hive-request-option')[1].fire('click');
  let card = draw();
  assert.equal(sent[0].option_id, 'b');
  assert.match(card.querySelector('.hive-request-status').textContent, /Sending your answer/);
  const chosen = card.querySelectorAll('.hive-request-option')[1];
  assert.match(chosen.attributes.class, /is-selected/);
  assert.equal(chosen.attributes['aria-pressed'], 'true');
  assert.ok(card.querySelectorAll('.hive-request-option').every(b => Object.hasOwn(b.attributes, 'disabled')));

  pending = false;
  callbacks[0].onReply({ ok: false, error: 'This request changed.' });
  card = draw();
  const error = card.querySelector('.hive-request-status');
  assert.equal(error.attributes.role, 'alert');
  assert.match(error.textContent, /Not saved: This request changed\. You can try again/);
  assert.ok(card.querySelectorAll('.hive-request-option').every(b => !Object.hasOwn(b.attributes, 'disabled')), 'the answer can be retried');

  card.querySelectorAll('.hive-request-option')[1].fire('click');
  assert.equal(sent[1].receipt, sent[0].receipt, 'a retry replays the same receipt');
  pending = false;
  callbacks[1].onReply({ ok: false, timeout: true, error: 'No reply from the server yet. The action may still complete; check before repeating it.' });
  card = draw();
  assert.match(card.querySelector('.hive-request-status').textContent, /Hive has not replied yet/);
  assert.match(card.querySelectorAll('.hive-request-option')[1].attributes.class, /is-selected/);

  Object.assign(r, { state: 'answered', revision: 2, answer: { author: 'human', optionId: 'b' }, delivery: { state: 'pending', attempts: [{ id: 'try', at: Date.now() }] } });
  const before = notices.length;
  callbacks[1].onLateReply({ ok: true, request: r });
  card = draw();
  assert.equal(notices.length, before, 'a late success does not repeat the toast');
  assert.equal(card.querySelector('.hive-request-status'), null);
  assert.match(card.textContent, /Choice: B \(b\)/);
  assert.match(card.textContent, /Answer delivery: pending/);
  assert.match(card.textContent, /Hive is delivering it to the requester/);
});

test('a failed answer delivery says so on the card and offers to send it again', (t) => {
  const f = fixture(t);
  const r = { id: 'hreq_failed', title: 'Decision', body: 'Choose', audience: 'human', state: 'answered', revision: 3, routeRevision: 1, answer: { author: 'human', text: 'Yes' }, delivery: { state: 'failed', error: 'Not reachable.', attempts: [{ id: 'try', at: Date.now() }] } };
  const card = requestCard(r, { cell: f.cell, ui: f.ui, ctx: { busy: () => false, notice() {}, send() {} } });
  assert.match(card.textContent, /Answer delivery: failed — Not reachable\./);
  assert.match(card.textContent, /saved but was not delivered/);
  assert.deepEqual(card.querySelector('.hive-request-actions').querySelectorAll('button').map(b => b.textContent), ['Send answer again', 'Dismiss']);
});

function requestHarness(t, r, extra = {}) {
  const f = fixture(t);
  f.cell.requests = { [r.id]: r };
  const sent = [], callbacks = [], notices = [];
  const ctx = { busy: () => false, notice: (text, opts) => notices.push({ text, ...opts }), send: (frame, cb) => { sent.push(frame); callbacks.push(cb); }, ...extra };
  const draw = () => requestCard(r, { cell: f.cell, ui: f.ui, ctx });
  const button = label => draw().querySelectorAll('button').find(b => b.textContent === label);
  return { f, sent, callbacks, notices, draw, button };
}

test('answering or dismissing a request confirms on the card without a success toast', (t) => {
  for (const action of ['answer', 'dismiss']) {
    const r = { id: `hreq_${action}`, cellId: 'cell_test', title: 'Decision', body: 'Choose', audience: 'human', state: 'open', revision: 1, routeRevision: 1, options: [{ id: 'a', label: 'A (Recommended)' }, { id: 'b', label: 'B' }] };
    const optimistic = createOptimistic();
    const { f, callbacks, notices } = requestHarness(t, r, { optimistic });
    const view = () => optimistic.apply({ cells: { cell_test: f.cell } }).cells.cell_test.requests[r.id];
    const draw = () => requestCard(view(), { cell: f.cell, ui: f.ui, ctx: { busy: () => false, notice: (text, opts) => notices.push({ text, ...opts }), send: (frame, cb) => callbacks.push(cb), optimistic } });
    if (action === 'answer') draw().querySelectorAll('.hive-request-option')[0].fire('click');
    else draw().querySelectorAll('button').find(b => b.textContent === 'Dismiss request').fire('click');
    callbacks[0].onReply({ ok: true });
    assert.deepEqual(notices, [], `${action}: no success toast`);
    const status = draw().querySelector('.hive-request-status');
    assert.equal(status.attributes.role, 'status');
    assert.equal(status.textContent, action === 'answer' ? 'Your answer is saved. Hive is delivering it to the requester.' : 'Request dismissed.');
  }
});

test('a request answer that fails still raises an error toast and an alert on the card', (t) => {
  const r = { id: 'hreq_err', title: 'Decision', body: 'Choose', audience: 'human', state: 'open', revision: 1, routeRevision: 1, options: [{ id: 'a', label: 'A' }] };
  const { callbacks, notices, draw } = requestHarness(t, r);
  draw().querySelectorAll('.hive-request-option')[0].fire('click');
  callbacks[0].onReply({ ok: false, error: 'This request changed.' });
  assert.deepEqual(notices.map(n => [n.text, n.severity]), [['This request changed.', 'error']]);
  assert.equal(draw().querySelector('.hive-request-status').attributes.role, 'alert');
});

test('sending an answer again confirms on the card until the delivery changes, without a success toast', (t) => {
  const r = { id: 'hreq_retry', title: 'Decision', body: 'Choose', audience: 'human', state: 'answered', revision: 3, routeRevision: 1, answer: { author: 'human', text: 'Yes' }, delivery: { state: 'failed', error: 'Not reachable.', attempts: [{ id: 'try1', at: Date.now() }] } };
  const { sent, callbacks, notices, draw, button } = requestHarness(t, r);
  button('Send answer again').fire('click');
  assert.equal(sent[0].type, 'hive-request-retry');
  callbacks[0].onReply({ ok: true, request: r });
  assert.deepEqual(notices, []);
  let card = draw();
  assert.match(card.textContent, /Sent again\. Hive is delivering it to the requester\./);
  assert.doesNotMatch(card.textContent, /saved but was not delivered/);
  r.delivery = { state: 'failed', error: 'Still not reachable.', attempts: [{ id: 'try1', at: 1 }, { id: 'try2', at: Date.now() }] };
  card = draw();
  assert.doesNotMatch(card.textContent, /Sent again/);
  assert.match(card.textContent, /saved but was not delivered/);

  button('Send answer again').fire('click');
  callbacks[1].onReply({ ok: false, error: 'Delivery refused.' });
  assert.deepEqual(notices.map(n => [n.text, n.severity]), [['Delivery refused.', 'error']]);
  card = draw();
  assert.doesNotMatch(card.textContent, /Sent again/);
  assert.match(card.querySelectorAll('p').find(p => p.attributes.role === 'alert').textContent, /Not saved: Delivery refused/);
});

test('an answer chosen from a notification, with no card on screen, still confirms by toast', (t) => {
  const r = { id: 'hreq_notify', title: 'Decision', body: 'Choose', audience: 'human', state: 'open', revision: 1, routeRevision: 1, options: [{ id: 'a', label: 'A' }] };
  const { callbacks, notices, draw } = requestHarness(t, r, { confirmByToast: true });
  draw().querySelectorAll('.hive-request-option')[0].fire('click');
  callbacks[0].onReply({ ok: true });
  assert.deepEqual(notices.map(n => [n.text, n.severity]), [['Answer saved.', 'success']]);
});

function scopedFixture(t) {
  const f = fixture(t);
  Object.assign(f.hive.beads, {
    'hive-cluster': { id: 'hive-cluster', title: 'Cluster', parentId: 'hive-root', kind: 'workstream' },
    'hive-child': { id: 'hive-child', title: 'Child', parentId: 'hive-cluster' },
  });
  f.cell.threads = [
    { id: 'thr_one', title: 'About one', beadId: 'hive-one', beads: [], lastAt: 4 },
    { id: 'thr_child', title: 'About child', beadId: 'hive-child', beads: [], lastAt: 3 },
    { id: 'thr_wide', title: 'Hive wide', beadId: null, beads: [], lastAt: 2 },
    { id: 'thr_mention', title: 'Mentions one', beadId: 'hive-two', beads: ['hive-one'], lastAt: 1 },
  ];
  const titles = () => f.draw().list.querySelectorAll('.hive-topic-title').map(el => el.textContent);
  const button = label => f.draw().head.querySelectorAll('button').find(el => el.textContent === label);
  return { ...f, titles, button };
}

test('selecting a cell filters topics to it, including topics whose messages are about it', t => {
  const f = scopedFixture(t);
  f.ui.selectBead('hive-one');
  assert.deepEqual(f.titles(), ['About one', 'Mentions one']);
});

test('selecting a cluster includes topics about its descendant cells', t => {
  const f = scopedFixture(t);
  f.ui.selectBead('hive-cluster');
  assert.deepEqual(f.titles(), ['About child']);
});

test('clicking off the cell shows every topic again', t => {
  const f = scopedFixture(t);
  f.ui.selectBead('hive-one');
  assert.equal(f.titles().length, 2);
  f.ui.selectBead(null);
  assert.deepEqual(f.titles(), ['About one', 'About child', 'Hive wide', 'Mentions one']);
  assert.equal(f.button('Show all'), undefined);
});

test('Show all overrides the filter while the cell stays selected and resets when the selection changes', t => {
  const f = scopedFixture(t);
  f.ui.selectBead('hive-one');
  f.button('Show all').fire('click');
  assert.equal(f.titles().length, 4);
  f.ui.selectBead('hive-one');
  assert.equal(f.titles().length, 4, 'reselecting the same cell keeps Show all');
  f.ui.selectBead('hive-cluster');
  assert.deepEqual(f.titles(), ['About child']);
  f.ui.selectBead('hive-one');
  assert.deepEqual(f.titles(), ['About one', 'Mentions one'], 'returning to the cell does not revive its old Show all');
  f.button('Show all').fire('click');
  f.ui.selectBead(null);
  f.ui.selectBead('hive-one');
  assert.deepEqual(f.titles(), ['About one', 'Mentions one']);
});

test('an earlier Show all does not carry over to a newly selected cell', t => {
  const f = scopedFixture(t);
  f.ui.selectBead('hive-one');
  f.ui.setAllTopics(f.cell.id, true);
  f.ui.selectBead('hive-two');
  assert.deepEqual(f.titles(), ['Mentions one']);
});

test('selecting another cell keeps an open topic open', t => {
  const f = scopedFixture(t);
  f.ui.selectBead(null);
  const wide = f.cell.threads.find(x => x.id === 'thr_wide');
  f.ui.openThreadFor(f.cell.id, wide.id, wide);
  f.ui.selectBead('hive-one');
  assert.equal(f.ui.openThread(f.cell.id), 'thr_wide');
  assert.notEqual(f.draw().list.attributes.class, 'hive-topics');
  f.ui.closeThread(f.cell.id);
  assert.deepEqual(f.titles(), ['About one', 'Mentions one']);
});

test('search narrows the selection filter rather than replacing it', t => {
  const f = scopedFixture(t);
  f.ui.selectBead('hive-one');
  f.ui.setSearchQuery('mentions');
  assert.deepEqual(f.titles(), ['Mentions one']);
  f.ui.setSearchQuery('child');
  assert.deepEqual(f.titles(), []);
});

test('topic list shows a crown count while an answer waits for pickup and clears on delivery', t => {
  const f = nativeFixture(t);
  const r = f.cell.requests[f.id];
  const pickup = () => f.draw().list.querySelector('.hive-answered');
  assert.equal(pickup(), null);
  assert.equal(f.draw().list.querySelector('.hive-unread')?.textContent, '1');
  Object.assign(r, { state: 'answered', answer: { author: 'human', text: 'Yes' }, delivery: { state: 'pending' } });
  assert.equal(f.draw().list.querySelector('.hive-unread'), null);
  assert.equal(pickup()?.textContent, '1');
  assert.equal(pickup().attributes.title, '1 answered: waiting for the session that asked to pick up');
  assert.equal(f.draw().head.querySelector('.hive-answered')?.textContent, '1');
  assert.equal(f.draw().head.querySelector('.hive-needs-count'), null);
  r.requesterSessionId = f.cell.queenSessionId;
  assert.equal(pickup().attributes.title, '1 answered: waiting for the queen to pick up');
  r.delivery.state = 'delivered';
  assert.equal(pickup(), null);
  assert.equal(f.draw().head.querySelector('.hive-answered'), null);
  assert.equal(f.draw().list.querySelector('.hive-unread'), null);
});

function optimisticCard(t) {
  const f = fixture(t), notices = [];
  const r = { id: 'hreq_0123456789ab', cellId: f.cell.id, title: 'API?', body: 'Choose', state: 'open', audience: 'human', revision: 1, routeRevision: 1, contentRevision: 1, options: [{ id: 'keep', label: 'Keep' }, { id: 'replace', label: 'Replace' }] };
  const optimistic = createOptimistic();
  const ctx = { busy: () => false, send: (frame, opts) => { f.sent.push(frame); f.replies.push(opts); }, notice: (text, opts) => notices.push({ text, opts }), optimistic };
  const draw = (server = r) => {
    const shown = optimistic.apply({ cells: { [f.cell.id]: { ...f.cell, requests: { [r.id]: server } } } }).cells[f.cell.id];
    return requestCard(shown.requests[r.id], { cell: shown, graph: {}, api: {}, ui: f.ui, ctx });
  };
  return { f, r, draw, notices };
}

test('a request answer shows as answered on the click, before the server replies', (t) => {
  const { f, r, draw } = optimisticCard(t);
  draw().querySelectorAll('.hive-request-option')[1].fire('click');
  assert.equal(f.sent.length, 1);
  let card = draw();
  assert.match(card.textContent, /Human answer/);
  assert.match(card.textContent, /Choice: Replace \(replace\)/);
  assert.match(card.textContent, /Saving your answer/);
  assert.equal(card.querySelector('.hive-request-option'), null);
  assert.equal(card.querySelector('textarea'), null);
  f.replies[0].onReply({ ok: true, request: { ...r, state: 'answered' } });
  card = draw();
  assert.match(card.textContent, /Choice: Replace/);
  assert.match(card.textContent, /Your answer is saved/);
  card = draw({ ...r, state: 'answered', answer: { author: 'human' }, delivery: { state: 'pending' } });
  assert.match(card.textContent, /Choice: Replace/, 'the graph mark never empties the answer');
  card = draw({ ...r, state: 'answered', answer: { author: 'human', optionId: 'replace', text: null, at: 5 }, delivery: { state: 'delivered' } });
  assert.match(card.textContent, /Choice: Replace/);
  assert.doesNotMatch(card.textContent, /Your answer is saved/);
});

test('a refused request answer rolls back to the open card with an error', (t) => {
  const { f, draw, notices } = optimisticCard(t);
  draw().querySelectorAll('.hive-request-option')[0].fire('click');
  assert.match(draw().textContent, /Human answer/);
  f.replies[0].onReply({ ok: false, error: 'This request is already answered or closed.' });
  const card = draw();
  assert.equal(card.querySelectorAll('.hive-request-option').length, 2);
  assert.doesNotMatch(card.textContent, /Human answer/);
  assert.match(card.textContent, /Not saved: This request is already answered or closed/);
  assert.equal(notices.at(-1).opts.severity, 'error');
});

test('an unanswered request answer stays shown as saving until Hive replies late', (t) => {
  const { f, draw, notices } = optimisticCard(t);
  draw().querySelectorAll('.hive-request-option')[0].fire('click');
  f.replies[0].onReply({ ok: false, timeout: true });
  assert.match(draw().textContent, /Human answer/);
  assert.match(draw().textContent, /Hive has not replied yet/);
  f.replies[0].onLateReply({ ok: false, error: 'offline' });
  assert.equal(draw().querySelectorAll('.hive-request-option').length, 2);
  assert.equal(notices.at(-1).opts.severity, 'error');
});

test('a dismissal closes the card on the click', (t) => {
  const { f, draw } = optimisticCard(t);
  descendants(draw()).find(el => el.tagName === 'button' && el.textContent === 'Dismiss request').fire('click');
  assert.equal(f.sent[0].type, 'hive-request-dismiss');
  const card = draw();
  assert.match(card.textContent, /Closed: dismissed by human/);
  assert.equal(card.querySelector('textarea'), null);
});

function optimisticThread(t) {
  const fx = inlineFixture(t);
  const optimistic = createOptimistic();
  fx.f.ctx.optimistic = optimistic;
  const plain = fx.f.draw;
  let version = 0;
  fx.f.draw = () => {
    fx.f.ctx.uiVersion = `o${++version}`;
    const cell = optimistic.apply({ cells: { [fx.f.cell.id]: fx.f.cell } }).cells[fx.f.cell.id];
    return renderConversation({ cell, hive: fx.f.hive, graph: { sessions: [] }, api: {}, ui: fx.f.ui, ctx: fx.f.ctx });
  };
  return { ...fx, optimistic, plain };
}

test('an inline reply shows in its topic on the click and the composer empties', (t) => {
  const { f, replyButton, inline, buttons, rows } = optimisticThread(t);
  replyButton(f.draw(), 'q2').fire('click');
  const box = inline(f.draw())[0];
  const input = box.querySelector('textarea');
  input.value = 'On it'; input.fire('input');
  buttons(box, 'Send reply').fire('click');
  let out = f.draw();
  const mine = rows(out).filter(el => (el.attributes.class || '').includes('hive-message-human'));
  assert.equal(mine.length, 1);
  assert.match(mine[0].textContent, /On it/);
  assert.match(mine[0].textContent, /Sending…/);
  assert.equal(mine[0].querySelectorAll('button').filter(b => b.textContent === 'Reply' || b.textContent === 'Withdraw').length, 0);
  assert.equal(inline(out).length, 0, 'the sent reply closes its composer');
  assert.equal(f.ui.draftFor(`${f.cell.id}:${thr}:inline`), '');
  assert.equal(rows(out).filter(el => el.dataset.id).length, 4, 'no message leaves the topic');
  f.replies.at(-1).onReply({ ok: true, messageId: 'h1', threadId: thr });
  assert.match(rows(f.draw()).find(el => (el.attributes.class || '').includes('hive-message-human')).textContent, /Saved/);
  f.cell.messages = [...f.cell.messages, { id: 'h1', author: 'human', text: 'On it', at: 40, n: 31, threadId: thr, replyTo: 'q2', response: { required: true, answers: [] }, delivery: { state: 'delivered' } }];
  out = f.draw();
  assert.deepEqual(rows(out).filter(el => el.dataset.id).map(el => el.dataset.id), ['q1', 'q2', 'q3', 'h1']);
});

test('a refused inline reply leaves the topic and returns its text to the composer', (t) => {
  const { f, replyButton, inline, buttons, rows, notices } = optimisticThread(t);
  replyButton(f.draw(), 'q2').fire('click');
  const box = inline(f.draw())[0];
  const input = box.querySelector('textarea');
  input.value = 'Try again'; input.fire('input');
  buttons(box, 'Send reply').fire('click');
  assert.equal(rows(f.draw()).filter(el => (el.attributes.class || '').includes('hive-message-human')).length, 1);
  f.replies.at(-1).onReply({ ok: false, error: 'offline' });
  const out = f.draw();
  assert.equal(rows(out).filter(el => (el.attributes.class || '').includes('hive-message-human')).length, 0);
  assert.equal(inline(out)[0].querySelector('textarea').value, 'Try again');
  assert.equal(notices.at(-1).opts.severity, 'error');
});
