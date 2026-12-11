import test from 'node:test';
import assert from 'node:assert/strict';
import { createUi } from './client.js';
import { revealMessage, cancelMessageReveal } from './deep-links.js';

function layout(t, { after = 0, outer = 0 } = {}) {
  const before = { ResizeObserver: globalThis.ResizeObserver, MutationObserver: globalThis.MutationObserver };
  const observers = [];
  globalThis.ResizeObserver = class {
    constructor(fn) { this.fn = fn; observers.push(this); }
    observe() {}
    disconnect() { this.disconnected = true; }
  };
  globalThis.MutationObserver = undefined;
  t.after(() => Object.assign(globalThis, before));
  const events = {};
  let top = 0, offset = 700, panelTop = 0;
  const panel = outer ? {
    dataset: { scrollKey: 'panel:c' }, clientHeight: outer, parentElement: null,
    getBoundingClientRect: () => ({ top: 0, bottom: outer, width: 400 }),
    get scrollTop() { return panelTop; },
    set scrollTop(n) { panelTop = Math.max(0, Math.min(n, 700 - outer)); },
  } : null;
  const list = {
    dataset: { scrollKey: 'messages:c:t' }, style: { space: '', getPropertyValue() { return this.space; }, setProperty(_key, value) { this.space = value; } }, clientHeight: 500, clientWidth: 400,
    children: [], parentElement: panel,
    getBoundingClientRect: () => ({ top: 100 - panelTop, bottom: 600 - panelTop, width: 400 }),
    get scrollHeight() { return Math.max(this.clientHeight, offset + 100 + after + (parseFloat(this.style.space) || 0)); },
    get scrollTop() { return top; },
    set scrollTop(n) { top = Math.max(0, Math.min(n, this.scrollHeight - this.clientHeight)); },
  };
  const item = {
    dataset: { id: 'request' }, parentElement: list,
    getBoundingClientRect: () => ({ top: 100 - panelTop + offset - top, bottom: 200 - panelTop + offset - top, width: 400, height: 100 }),
    scrollIntoView() { list.scrollTop = offset; },
  };
  const tail = { dataset: { id: 'tail' }, parentElement: list, getBoundingClientRect: () => ({ top: 200 - panelTop + offset - top, bottom: 200 - panelTop + offset - top + after, width: 400, height: after }) };
  list.children = [item, tail];
  const root = {
    clientWidth: 800, querySelectorAll: () => [item],
    addEventListener(type, fn) { (events[type] ||= new Set()).add(fn); },
    removeEventListener(type, fn) { events[type]?.delete(fn); },
  };
  if (panel) panel.parentElement = root;
  const shown = () => {
    const r = item.getBoundingClientRect(), l = list.getBoundingClientRect();
    return r.top >= Math.max(l.top, 0) && r.bottom <= Math.min(l.bottom, outer || Infinity);
  };
  return { root, list, item, panel, shown, grow(n) { after += n; }, shift(n) { offset += n; }, resize() { for (const o of observers) if (!o.disconnected) o.fn([]); }, fire(type, props = {}) { for (const fn of events[type] || []) fn({ type, ...props }); } };
}

test('a message with more below it than the view holds is aligned at the pane top', t => {
  const f = layout(t, { after: 600 });
  assert.equal(revealMessage(f.root, 'request'), true);
  assert.equal(f.item.getBoundingClientRect().top, 100);
});

test('the last message is shown with the view at the bottom, not at the top', t => {
  const f = layout(t);
  assert.equal(revealMessage(f.root, 'request'), true);
  assert.equal(f.list.scrollTop, f.list.scrollHeight - f.list.clientHeight);
  assert.equal(f.item.getBoundingClientRect().top, 500);
});

test('a message followed only by what fits in the view is shown with the view at the bottom', t => {
  const f = layout(t, { after: 300 });
  revealMessage(f.root, 'request');
  assert.equal(f.list.scrollTop, f.list.scrollHeight - f.list.clientHeight);
  assert.equal(f.item.getBoundingClientRect().top, 200);
});

test('scrolling up after jumping to the last message moves only as far as the reader scrolls', t => {
  const f = layout(t);
  let released = false;
  revealMessage(f.root, 'request', () => { released = true; });
  const height = f.list.scrollHeight;
  f.fire('wheel');
  f.list.scrollTop -= 40;
  f.fire('scroll', { target: f.list });
  assert.equal(released, true);
  assert.equal(f.list.scrollHeight, height, 'releasing the reveal does not change the list height');
  assert.equal(f.list.scrollTop, 260);
  assert.equal(f.item.getBoundingClientRect().top, 540);
});

test('a reply arriving while the jump is held keeps the view at the bottom while it still fits', t => {
  const f = layout(t);
  revealMessage(f.root, 'request');
  f.grow(150);
  f.resize();
  assert.equal(f.list.scrollTop, f.list.scrollHeight - f.list.clientHeight);
  f.grow(400);
  f.resize();
  assert.equal(f.item.getBoundingClientRect().top, 100, 'once more follows than the view holds, the message is aligned at the top again');
});

test('late image/markdown layout and subsequent scroll restoration keep the request aligned', t => {
  const f = layout(t, { after: 600 });
  revealMessage(f.root, 'request');
  f.shift(300);
  f.resize();
  assert.equal(f.item.getBoundingClientRect().top, 100);
  f.list.scrollTop = 10;
  revealMessage(f.root, 'request');
  assert.equal(f.item.getBoundingClientRect().top, 100);
  f.fire('wheel');
  f.list.scrollTop = 20;
  f.shift(200);
  f.resize();
  assert.equal(f.list.scrollTop, 20, 'reader scrolling releases the reveal');
  cancelMessageReveal(f.root);
  assert.equal(f.list.scrollTop, 20);
});

import { installDom, walk } from '../test/helpers/dom.mjs';
import { waitingSection, openWaitingMenu, disposeWaitingMenu } from './waiting-view.js';
import { needsRows, inboxRow } from './global-inbox.js';
import { createRequestNotifications } from './requests.js';
import { hiveLink, installHiveLinks } from './deep-links.js';

for (const path of ['waiting menu', 'request section', 'global inbox', 'notification popup', 'pasted deep link']) {
  test(`${path} preserves the appropriate topic or explicit message destination`, async t => {
    installDom(t);
    const f = layout(t, { after: 600 });
    const request = { id: 'r', cellId: 'c', threadId: 'topic', messageId: 'request', beadId: 'b', audience: 'human', state: 'open', title: 'Choose', body: 'Pick one', routeRevision: 1, revision: 1 };
    const cell = { id: 'c', rootBeadId: 'b', enabled: true, requests: { r: request }, threads: [], messages: [], bindings: [] };
    const ctx = { hive: { cells: { c: cell }, beads: { b: { id: 'b', title: 'Work' } } }, graph: { sessions: [] }, ui: createUi() };
    let href;
    if (path === 'waiting menu' || path === 'request section') {
      let section;
      if (path === 'waiting menu') {
        openWaitingMenu(ctx, [{ id: 'request:r', kind: 'request', cellId: 'c', beadIds: ['b'], title: 'Choose', threadId: 'topic', messageId: 'request' }]);
        section = document.body;

      } else section = waitingSection(ctx, ctx.hive.beads.b);
      href = walk(section).find(el => el.tagName === 'a').getAttribute('href');
      if (path === 'waiting menu') disposeWaitingMenu();
    } else if (path === 'global inbox') {
      const row = needsRows(ctx, [cell])[0];
      href = walk(inboxRow(ctx, row)).find(el => el.tagName === 'a').getAttribute('href');
    } else if (path === 'notification popup') {
      let answer;
      const notify = createRequestNotifications({ ui: { notify: () => new Promise(resolve => { answer = resolve; }) } }, { open: url => { href = url; } });
      notify({ cells: {} });
      notify(ctx.hive);
      answer('open');
      await Promise.resolve();
    } else href = hiveLink('c', 'topic', 'request');
    let target;
    const win = { location: { hash: href }, history: { replaceState(_s, _t, hash) { win.location.hash = hash; } }, addEventListener() {}, removeEventListener() {} };
    const bridge = installHiveLinks(win, value => {
      target = value;
      revealMessage(f.root, value.messageId);
    });
    t.after(() => bridge.dispose());
    if (path !== 'pasted deep link') {
      assert.deepEqual(target, { cellId: 'c', threadId: 'topic', messageId: null });
      return;
    }
    assert.deepEqual(target, { cellId: 'c', threadId: 'topic', messageId: 'request' });
    assert.equal(f.item.getBoundingClientRect().top, 100);
    f.shift(250);
    f.resize();
    assert.equal(f.item.getBoundingClientRect().top, 100);
  });
}

test('untracked scrolling releases alignment for focus, find and assistive technology', t => {
  const f = layout(t, { after: 600 });
  let cancelled = false;
  revealMessage(f.root, 'request', () => { cancelled = true; });
  f.list.scrollTop = 15;
  f.fire('scroll', { target: f.list });
  assert.equal(cancelled, true);
  f.shift(200);
  f.resize();
  assert.equal(f.list.scrollTop, 15);
});


test('a topic shorter than its viewport stays where it is', t => {
  const f = layout(t);
  f.shift(-700);
  revealMessage(f.root, 'request');
  assert.equal(f.list.scrollTop, 0);
  assert.equal(f.item.getBoundingClientRect().top, 100);
});

for (const [name, outer] of [['taller', 700], ['shorter', 300]]) {
  test(`with a ${name} scrolling panel around the list, a message with more below it than the list shows is aligned at the top`, t => {
    const f = layout(t, { after: 500, outer });
    revealMessage(f.root, 'request');
    assert.equal(f.item.getBoundingClientRect().top, Math.max(f.list.getBoundingClientRect().top, 0));
    assert.ok(f.shown());
  });

  test(`with a ${name} scrolling panel around the list, the last message is shown at the bottom of the list`, t => {
    const f = layout(t, { after: name === 'shorter' ? 150 : 0, outer });
    revealMessage(f.root, 'request');
    assert.equal(f.list.scrollTop, f.list.scrollHeight - f.list.clientHeight);
    assert.ok(f.shown(), 'the message stays fully in view');
    if (name === 'shorter') assert.equal(f.list.getBoundingClientRect().bottom, outer, 'the panel shows the end of the list');
  });
}
