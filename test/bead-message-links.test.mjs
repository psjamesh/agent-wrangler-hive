import test from 'node:test';
import assert from 'node:assert/strict';
import { markdown, linkBeads } from '../public/dom.js';
import client, { createUi } from '../public/client.js';
import { renderConversation } from '../public/conversation.js';
import { requestCard } from '../public/requests.js';
import { renderHexMap } from '../public/hex-grid.js';

class Node {
  constructor(tag, text = '') { this.tagName = tag?.toUpperCase(); this.nodeType = tag ? 1 : 3; this.data = text; this.childNodes = []; this.attributes = {}; this.dataset = {}; this.style = {}; this.events = {}; this.classes = new Set(); this.classList = { add: (...xs) => xs.forEach(x => this.classes.add(x)), remove: (...xs) => xs.forEach(x => this.classes.delete(x)), contains: x => this.classes.has(x), toggle: (x, on) => on ? this.classes.add(x) : this.classes.delete(x) }; }
  get children() { return this.childNodes.filter(n => n.nodeType === 1); }
  append(...nodes) { for (const node of nodes) { node.parentNode = this; this.childNodes.push(node); } }
  replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes); }
  insertBefore(node, ref) { if (node.parentNode) node.parentNode.removeChild(node); node.parentNode = this; const i = ref ? this.childNodes.indexOf(ref) : -1; if (i < 0) this.childNodes.push(node); else this.childNodes.splice(i, 0, node); }
  removeChild(node) { const i = this.childNodes.indexOf(node); if (i >= 0) this.childNodes.splice(i, 1); node.parentNode = null; }
  get lastChild() { return this.childNodes.at(-1) || null; }
  setAttribute(k, v) { this.attributes[k] = v; if (k === 'class') this.classes = new Set(v.split(' ')); }
  getAttribute(k) { return this.attributes[k]; }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(k, fn) { (this.events[k] ||= []).push(fn); }
  fire(k) { const e = { preventDefault() {}, stopPropagation() {} }; for (const fn of this.events[k] || []) fn(e); }
  replaceWith(...nodes) { const p = this.parentNode; const i = p.childNodes.indexOf(this); p.childNodes.splice(i, 1, ...nodes); for (const n of nodes) n.parentNode = p; this.parentNode = null; }
  get textContent() { return this.nodeType === 3 ? this.data : this.childNodes.map(n => n.textContent).join(''); }
  set textContent(s) { this.childNodes = []; this.append(new Node(null, s)); }
  set innerHTML(s) { const stack = [this]; for (const part of s.split(/(<[^>]+>)/).filter(Boolean)) { if (part.startsWith('</')) stack.pop(); else if (part.startsWith('<')) { const n = new Node(part.match(/^<(\w+)/)[1]); const href = part.match(/href="([^"]+)"/); if (href) n.setAttribute('href', href[1]); stack.at(-1).append(n); stack.push(n); } else stack.at(-1).append(new Node(null, part)); } }
  querySelectorAll(selector) { return this.childNodes.flatMap(n => [...(n.nodeType === 1 && (selector === 'a[href]' ? n.tagName === 'A' && n.getAttribute('href') : n.tagName === selector.toUpperCase()) ? [n] : []), ...n.querySelectorAll(selector)]); }
  isEqualNode(o) { return this.nodeType === o.nodeType && this.data === o.data && JSON.stringify(this.attributes) === JSON.stringify(o.attributes) && this.childNodes.length === o.childNodes.length && this.childNodes.every((n, i) => n.isEqualNode(o.childNodes[i])); }
  getBoundingClientRect() { return { x: 0, y: 0, width: 800, height: 600, left: 0, top: 0, right: 800, bottom: 600 }; }
}
function dom(t) {
  const old = { document: globalThis.document, Node: globalThis.Node, requestAnimationFrame: globalThis.requestAnimationFrame };
  globalThis.requestAnimationFrame = () => {};
  globalThis.Node = Node;
  globalThis.document = { createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag), createTextNode: s => new Node(null, s) };
  t.after(() => Object.assign(globalThis, old));
}

test('message markdown links known cell beads across formatting and code but leaves existing links and unknown ids alone', t => {
  dom(t);
  const text = 'hive-one, hive-unknown; xhive-one hive-one_extra hive-one.txt';
  const el = markdown({ ui: { markdownPreview: () => `<p>${text} <strong>hive-two</strong> <code>hive-one</code></p><pre><code>hive-two</code></pre><a href="https://example.com">hive-one</a>` } }, '', {
    beadIds: new Set(['hive-one', 'hive-two']), cellId: 'cell-one',
  });
  assert.deepEqual(el.querySelectorAll('a').map(a => a.textContent), ['hive-one', 'hive-two', 'hive-one', 'hive-two', 'hive-one']);
  assert.equal(el.querySelectorAll('a')[0].getAttribute('href'), '#view=ext:hive:overview&hive=cell-one&bead=hive-one&pane=details');
  assert.deepEqual(el.querySelectorAll('code').map(n => n.querySelectorAll('a').length), [1, 1]);
  assert.equal(el.querySelectorAll('a').at(-1).getAttribute('href'), 'https://example.com');
});

test('described references show title and status, link other hives without opening locally, and stay plain when unknown', t => {
  dom(t);
  const opened = [];
  const describe = id => ({ 'hive-one': { cellId: 'cell-one', title: 'One · Open' }, 'hive-far': { cellId: 'cell-two', title: 'Far · Done · in Other hive' } })[id] || null;
  const el = markdown({}, 'hive-one hive-far hive-gone', { beadIds: new Set(['hive-one']), cellId: 'cell-one', describe, onOpen: id => opened.push(id) });
  const [one, far] = el.querySelectorAll('a');
  assert.deepEqual(el.querySelectorAll('a').map(a => a.textContent), ['hive-one', 'hive-far']);
  assert.equal(one.getAttribute('title'), 'One · Open');
  assert.equal(far.getAttribute('title'), 'Far · Done · in Other hive');
  assert.equal(far.getAttribute('href'), '#view=ext:hive:overview&hive=cell-two&bead=hive-far&pane=details');
  far.fire('click'); one.fire('click');
  assert.deepEqual(opened, ['hive-one']);
});

test('inert references are hover spans for text inside controls', t => {
  dom(t);
  const highlights = [];
  const label = document.createElement('span');
  label.append(document.createTextNode('Ship hive-one first'));
  linkBeads(label, { beadIds: new Set(['hive-one']), cellId: 'c', inert: true, describe: () => ({ cellId: 'c', title: 'One · Open' }), onHighlight: (...args) => highlights.push(args) });
  assert.equal(label.querySelectorAll('a').length, 0);
  const span = label.querySelectorAll('span')[0];
  assert.equal(span.textContent, 'hive-one');
  assert.equal(span.getAttribute('title'), 'One · Open');
  span.fire('pointerenter');
  assert.deepEqual(highlights, [['hive-one', 'pointer']]);
});

test('plain messages linkify safely and pointer, focus and click call the bead actions', t => {
  dom(t);
  const actions = [];
  const el = markdown({}, '<img> hive-one & hive-one.', { beadIds: new Set(['hive-one']), cellId: 'c', onHighlight: (id, source) => actions.push([id, source]), onOpen: id => actions.push(['open', id]) });
  assert.equal(el.textContent, '<img> hive-one & hive-one.');
  const [a, b] = el.querySelectorAll('a');
  assert.ok(a); assert.ok(b);
  a.fire('pointerenter'); a.fire('pointerleave'); a.fire('focus'); a.fire('blur'); a.fire('click');
  assert.deepEqual(actions, [['hive-one', 'pointer'], [null, 'pointer'], ['hive-one', 'focus'], [null, 'focus'], ['open', 'hive-one']]);
});

test('reference highlighting reuses map focus and restores pointer, keyboard and selection highlights', t => {
  dom(t);
  const map = renderHexMap({ viewKey: 'reference-test', size: 60, bounds: { x: 0, y: 0, w: 200, h: 200 }, selectedId: 'hive-one', items: ['hive-one', 'hive-two'].map((id, i) => ({ id, x: i * 100, y: 0, local: { q: i, r: 0 }, titleText: id })), relations: new Map(['hive-one', 'hive-two'].map(id => [id, { prereq: [], dependents: [] }])) });
  const all = n => [n, ...n.childNodes.flatMap(all)];
  const tile = id => all(map.el).find(n => n.dataset.tileId === id);
  map.highlightReference('hive-two', 'pointer');
  assert.ok(tile('hive-two').classes.has('is-focus'));
  map.highlightReference('hive-one', 'focus');
  map.highlightReference(null, 'pointer');
  assert.ok(tile('hive-one').classes.has('is-focus'));
  tile('hive-two').fire('pointerenter');
  assert.ok(tile('hive-two').classes.has('is-focus'));
  tile('hive-two').fire('pointerleave');
  assert.ok(tile('hive-one').classes.has('is-focus'));
  map.highlightReference(null, 'focus');
  assert.ok(tile('hive-one').classes.has('is-focus'));
  assert.ok(!tile('hive-two').classes.has('is-focus'));
});

for (const sessionId of ['queen', 'worker']) {
  test(`${sessionId} messages open their own cells in Details and link other hives' cells to that hive`, t => {
    dom(t);
    const values = new Map([['cell', JSON.stringify('cell-one')]]);
    client.register({ api: { storage: { get: k => values.get(k), set: (k, v) => values.set(k, v), remove: k => values.delete(k) } }, register() {} });
    const ui = createUi();
    const highlights = [];
    const cell = { id: 'cell-one', rootBeadId: 'hive-root', enabled: true, queenSessionId: 'queen', messages: [{ id: 'm', author: 'session', sessionId, text: 'hive-one hive-two hive-missing', at: 1 }] };
    const hive = { cells: { 'cell-one': cell, 'cell-two': { id: 'cell-two', taskId: 'task-two', rootBeadId: 'another-root' } }, beads: {
      'hive-root': { id: 'hive-root' },
      'hive-one': { id: 'hive-one', parentId: 'hive-root', title: 'One', status: 'open' },
      'another-root': { id: 'another-root', title: 'Elsewhere' },
      'hive-two': { id: 'hive-two', parentId: 'another-root', title: 'Two', status: 'closed', outcome: 'done' },
    } };
    const out = renderConversation({ cell, hive, graph: { sessions: [], tasks: { tasks: [{ id: 'task-two', name: 'Other hive' }] } }, api: {}, ui, ctx: { busy: () => false, beadReference: { highlight: (...args) => highlights.push(args) } } });
    const links = out.list.querySelectorAll('a');
    assert.deepEqual(links.map(a => a.textContent), ['hive-one', 'hive-two']);
    assert.equal(links[0].getAttribute('title'), 'One · Open');
    assert.equal(links[1].getAttribute('title'), 'Two · Done · in Other hive');
    assert.equal(links[1].getAttribute('href'), '#view=ext:hive:overview&hive=cell-two&bead=hive-two&pane=details');
    links[1].fire('focus');
    links[0].fire('focus');
    assert.deepEqual(highlights, [['hive-one', 'focus']]);
    links[0].fire('click');
    assert.equal(ui.selectedBeadId(), 'hive-one');
    assert.equal(ui.pane(), 'details');
  });
}

test('request cards link ids in titles, bodies, rewrites and recommendations, with hover-only references in options', t => {
  dom(t);
  const values = new Map([['cell', JSON.stringify('cell-one')]]);
  client.register({ api: { storage: { get: k => values.get(k), set: (k, v) => values.set(k, v), remove: k => values.delete(k) } }, register() {} });
  const ui = createUi();
  const request = {
    id: 'r', audience: 'human', state: 'open', title: 'Ship hive-one?', body: 'Original hive-one', createdAt: 1, threadId: 't', messageId: 'm', requesterSessionId: 'worker', contentRevision: 1,
    forwarded: { title: 'Ship hive-one first?', body: 'Rewrite `hive-one`', recommendation: 'Do hive-one', contentRevision: 1 },
    options: [{ id: 'yes', label: 'Ship hive-one', description: 'Then hive-one again' }],
  };
  const cell = { id: 'cell-one', rootBeadId: 'hive-root', enabled: true, queenSessionId: 'queen', requests: { r: request }, threads: [{ id: 't', title: 'Topic' }], messages: [{ id: 'm', threadId: 't', author: 'session', sessionId: 'worker', requestId: 'r', text: request.title, at: 1 }] };
  const hive = { cells: { 'cell-one': cell }, beads: { 'hive-root': { id: 'hive-root' }, 'hive-one': { id: 'hive-one', parentId: 'hive-root', title: 'One', status: 'open' } } };
  const card = requestCard(request, { cell, graph: { sessions: [] }, api: {}, ui, ctx: { hive, busy: () => false, send() {}, notice() {} } });
  const linked = card.querySelectorAll('a').filter(a => a.textContent === 'hive-one');
  assert.equal(linked.length, 5);
  for (const a of linked) assert.equal(a.getAttribute('title'), 'One · Open');
  const option = card.querySelectorAll('button')[0];
  assert.equal(option.querySelectorAll('a').length, 0);
  assert.deepEqual(option.querySelectorAll('span').filter(s => s.getAttribute('class') === 'hive-bead-reference').map(s => s.textContent), ['hive-one', 'hive-one']);
});

for (const rendered of [false, true]) {
  test(`bead links exclude URI contents with ${rendered ? 'rendered Markdown' : 'the plain text fallback'}`, t => {
    dom(t);
    const text = 'ssh://example.com/hive-one file:///tmp/hive-one mailto:hive-one@example.com hive-one';
    const api = rendered ? { ui: { markdownPreview: () => `<p>${text}</p>` } } : {};
    const el = markdown(api, text, { beadIds: new Set(['hive-one']), cellId: 'cell-one' });
    assert.deepEqual(el.querySelectorAll('a').map(a => a.textContent), ['hive-one']);
  });
}

test('inline formatting preserves visible word and URI boundaries', t => {
  dom(t);
  const html = '<p>t<strong>hive-one</strong> <em>hive-one</em>t ssh://example.com/<strong>hive-one</strong> <code>t</code><em>hive-one</em> <strong>hive-one</strong><a href="https://example.com">t</a></p>';
  const el = markdown({ ui: { markdownPreview: () => html } }, '', { beadIds: new Set(['hive-one']), cellId: 'cell-one' });
  assert.deepEqual(el.querySelectorAll('a').map(a => a.textContent), ['t']);
});

test('paragraphs and line breaks separate words while punctuation preserves formatted references', t => {
  dom(t);
  const html = '<p>t</p><p><strong>hive-one</strong></p><p>(<em>hive-one</em>),</p><p>t<br></br><strong>hive-one</strong></p>';
  const el = markdown({ ui: { markdownPreview: () => html } }, '', { beadIds: new Set(['hive-one']), cellId: 'cell-one' });
  assert.deepEqual(el.querySelectorAll('a').map(a => a.textContent), ['hive-one', 'hive-one', 'hive-one']);
});

test('request-body Hive message links stay navigable in the same tab, other hash and relative links stay inert', t => {
  dom(t);
  const link = '#view=ext:hive:overview&hive=cell_x&topic=thr_other&message=msg_target';
  const html = `<p><a href="${link}">Open Hive message</a> <a href="#view=search">grid</a> <a href="javascript:alert(1)">js</a> <a href="https://example.com">web</a></p>`;
  const el = markdown({ ui: { markdownPreview: () => html } }, '');
  const anchors = el.querySelectorAll('a');
  assert.deepEqual(anchors.map(a => a.getAttribute('href')), [link, undefined, undefined, 'https://example.com']);
  assert.equal(anchors[0].target, undefined);
  assert.equal(anchors[3].target, '_blank');
});

for (const available of [true, false]) test(`session Markdown and bare fragments are ${available ? 'in-app links' : 'plain text for unavailable sessions'}`, t => {
  dom(t);
  const html = '<p><a href="#session=worker">Open session</a> #session=worker <code>#session=worker</code></p>';
  const el = markdown({ ui: { markdownPreview: () => html } }, '', { sessions: available ? [{ sessionId: 'worker' }] : [] });
  const links = el.querySelectorAll('a[href]');
  assert.equal(links.length, available ? 2 : 0);
  for (const link of links) {
    assert.equal(link.getAttribute('href'), '#session=worker');
    assert.ok(!link.target || link.target === '_self');
  }
  assert.match(el.textContent, /Open session/);
});

test('request cards link explicit target and forwarded requester; archived references are plain text', async t => {
  dom(t);
  const { requestCard } = await import('../public/requests.js');
  const ui = createUi(), ctx = { busy: () => false };
  const r = { id: 'r', audience: 'human', title: 'Approve command', body: 'Review this command.', state: 'resolved', requesterSessionId: 'worker', sessionLink: { sessionId: 'target', label: 'Command session' }, requesterSessionLink: { sessionId: 'worker', label: 'Open requester session' } };
  const graph = { sessions: [{ sessionId: 'worker' }, { sessionId: 'target', archived: true }] };
  const el = requestCard(r, { cell: { id: 'cell' }, graph, api: {}, ui, ctx });
  assert.deepEqual(el.querySelectorAll('a[href]').map(a => a.getAttribute('href')), ['#session=worker']);
  assert.match(el.textContent, /Command session/);
});

for (const target of [{ sessionId: 'target' }, { sessionId: 'target', archived: true }, null]) test(`message references render safely for ${target ? target.archived ? 'archived' : 'available' : 'unknown'} sessions`, t => {
  dom(t);
  const ui = createUi();
  const cell = { id: 'cell', rootBeadId: 'root', enabled: true, messages: [{ id: 'm', author: 'session', sessionId: 'queen', text: 'Approve the build command.', at: 1, sessionLink: { sessionId: 'target', label: 'Build session' } }] };
  const out = renderConversation({ cell, hive: { beads: { root: { id: 'root' } } }, graph: { sessions: target ? [target] : [] }, api: {}, ui, ctx: { busy: () => false } });
  assert.equal(out.list.querySelectorAll('a[href]').length, target && !target.archived ? 1 : 0);
  assert.match(out.list.textContent, /Build session/);
});

test('request Markdown preserves session fragments and strips archived and unknown destinations', async t => {
  dom(t);
  const { requestCard } = await import('../public/requests.js');
  const api = { ui: { markdownPreview: () => '<p><a href="#session=worker">Worker</a> <a href="#session=old">Archived</a> <a href="#session=missing">Unknown</a></p>' } };
  const r = { id: 'r', title: 'Approve command', audience: 'human', state: 'resolved', body: 'Links' };
  const el = requestCard(r, { cell: { id: 'cell' }, graph: { sessions: [{ sessionId: 'worker' }, { sessionId: 'old', archived: true }] }, api, ui: createUi(), ctx: { busy: () => false } });
  assert.deepEqual(el.querySelectorAll('a[href]').map(a => a.getAttribute('href')), ['#session=worker']);
  assert.match(el.textContent, /Archived Unknown/);
});

for (const scenario of [
  { name: 'worker requester without forwarding', requesterSessionId: 'worker', expected: ['#session=worker'] },
  { name: 'queen requester', requesterSessionId: 'queen', expected: [] },
  { name: 'queen with legacy requester link', requesterSessionId: 'queen', requesterSessionLink: { sessionId: 'queen', label: 'Open requester session' }, expected: [] },
  { name: 'queen with explicit target', requesterSessionId: 'queen', sessionLink: { sessionId: 'target', label: 'Build session' }, expected: ['#session=target'] },
  { name: 'worker with separate target', requesterSessionId: 'worker', sessionLink: { sessionId: 'target', label: 'Build session' }, expected: ['#session=target', '#session=worker'] },
  { name: 'worker with same target', requesterSessionId: 'worker', sessionLink: { sessionId: 'worker', label: 'Build session' }, expected: ['#session=worker'] },
  { name: 'missing requester', expected: [] },
]) test(`opened request session links: ${scenario.name}`, async t => {
  dom(t);
  const { requestCard } = await import('../public/requests.js');
  const r = { id: 'r', audience: 'human', title: 'Approve command', body: 'Review this command.', state: 'resolved', ...scenario };
  const graph = { sessions: ['worker', 'queen', 'target'].map(sessionId => ({ sessionId })) };
  const el = requestCard(r, { cell: { id: 'cell', queenSessionId: 'queen' }, graph, api: {}, ui: createUi(), ctx: { busy: () => false } });
  assert.deepEqual(el.querySelectorAll('a[href]').map(a => a.getAttribute('href')), scenario.expected);
});

test('search highlighting inside an id keeps one hover reference with its title', async t => {
  dom(t);
  const { marked, previewReferences } = await import('../public/global-inbox.js');
  const { h } = await import('../public/dom.js');
  const cell = { id: 'cell-one', rootBeadId: 'hive-root' };
  const hive = { cells: { 'cell-one': cell }, beads: { 'hive-root': { id: 'hive-root' }, 'hive-one': { id: 'hive-one', parentId: 'hive-root', title: 'One', status: 'open' } } };
  for (const query of ['one', 'iv']) {
    const el = previewReferences({ hive }, cell.id, h('span', {}, marked('See hive-one and hive-one.', query)));
    const refs = el.querySelectorAll('span').filter(n => n.getAttribute('class') === 'hive-bead-reference');
    assert.deepEqual(refs.map(n => [n.textContent, n.getAttribute('title'), n.querySelectorAll('mark').length]), [['hive-one', 'One · Open', 1], ['hive-one', 'One · Open', 1]]);
    assert.equal(el.textContent, 'See hive-one and hive-one.');
  }
});

test('answered choices link their ids', t => {
  dom(t);
  const cell = { id: 'cell-one', rootBeadId: 'hive-root' };
  const hive = { cells: { 'cell-one': cell }, beads: { 'hive-root': { id: 'hive-root' }, 'hive-one': { id: 'hive-one', parentId: 'hive-root', title: 'One', status: 'open' } } };
  const card = requestCard({ id: 'r', audience: 'human', state: 'answered', title: 'Question', body: 'Body', options: [{ id: 'yes', label: 'Ship hive-one' }], answer: { author: 'human', optionId: 'yes' }, delivery: { state: 'delivered' } }, { cell, graph: { sessions: [] }, api: {}, ui: createUi(), ctx: { hive, busy: () => false } });
  assert.equal(card.querySelectorAll('a').filter(n => n.textContent === 'hive-one').length, 1);
});

test('cached message references refresh their status', t => {
  dom(t);
  const cell = { id: 'cell-one', rootBeadId: 'hive-root', enabled: true, messages: [{ id: 'm', author: 'session', text: 'hive-one', at: 1 }] };
  const hive = { cells: { 'cell-one': cell }, beads: { 'hive-root': { id: 'hive-root' }, 'hive-one': { id: 'hive-one', parentId: 'hive-root', title: 'One', status: 'open' } } };
  const args = { cell, hive, graph: { sessions: [] }, api: {}, ui: createUi(), ctx: { uiVersion: 0, busy: () => false } };
  renderConversation(args);
  Object.assign(hive.beads['hive-one'], { status: 'closed', outcome: 'done' });
  assert.equal(renderConversation(args).list.querySelectorAll('a')[0].getAttribute('title'), 'One · Done');
});

test('a Markdown session link in a request body opens the Inspect overlay over the open hive', async t => {
  dom(t);
  const { requestCard } = await import('../public/requests.js');
  const values = new Map([['cell', JSON.stringify('cell')]]);
  const mounted = [];
  let view;
  client.register({ api: {
    state: () => ({ hive: { cells: { cell: { id: 'cell', enabled: true } }, beads: {} } }),
    storage: { get: k => values.get(k), set: (k, v) => values.set(k, v), remove: k => values.delete(k) },
    mountSession: (el, sessionId) => { mounted.push(sessionId); return { sessionId, show() {}, unmount() {} }; },
  }, register(kind, value) { if (kind === 'view') view = value; } });
  view.update(null, null, { sessions: [{ sessionId: 'worker' }], tasks: [] });
  const api = { ui: { markdownPreview: () => '<p><a href="#session=worker">Worker</a></p>' } };
  const r = { id: 'r', title: 'Approve command', audience: 'human', state: 'open', body: 'Links' };
  const el = requestCard(r, { cell: { id: 'cell' }, graph: { sessions: [{ sessionId: 'worker' }] }, api, ui: createUi(), ctx: { busy: () => false } });
  const [link] = el.querySelectorAll('a[href]');
  let prevented = false;
  for (const fn of link.events.click) fn({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(mounted, ['worker']);
});
