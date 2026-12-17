import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, fire } from './helpers/dom.mjs';
import client, { createUi } from '../public/client.js';
import { sessionReference } from '../public/dom.js';
import { sessionLinkGuard } from '../public/session-links.js';

test('the session link guard opens a live session in the overlay and keeps fallbacks', () => {
  const notices = [], inspected = [];
  let overlay = true;
  const guard = sessionLinkGuard({
    sessions: () => [{ sessionId: 'live' }],
    history: () => [{ sessionId: 'old' }],
    notice: text => notices.push(text),
    inspect: id => { inspected.push(id); return overlay; },
  });
  assert.equal(guard('live'), false);
  assert.deepEqual(inspected, ['live']);
  overlay = false;
  assert.equal(guard('live'), true);
  assert.equal(guard('old'), false);
  assert.equal(guard('missing'), false);
  assert.deepEqual(inspected, ['live', 'live']);
  assert.equal(notices.length, 2);
  assert.match(notices[0], /archived/);
});

function setup(t, { cellOpen = true, mountSession = true } = {}) {
  installDom(t);
  const values = new Map();
  const mounted = [];
  const hive = { cells: { cell: { id: 'cell', enabled: true } }, beads: {} };
  const api = {
    state: () => ({ hive }),
    storage: { get: k => values.get(k), set: (k, v) => values.set(k, v), remove: k => values.delete(k) },
    ...(mountSession ? { mountSession: (el, sessionId) => { mounted.push(sessionId); return { sessionId, show() {}, unmount() {} }; } } : {}),
  };
  let view;
  client.register({ api, register(kind, value) { if (kind === 'view') view = value; } });
  const ui = createUi();
  if (cellOpen) ui.openCell('cell');
  view.update(null, null, { sessions: [{ sessionId: 'worker' }, { sessionId: 'old', archived: true }], tasks: [], history: [{ sessionId: 'old' }] });
  return { ui, mounted, graph: { sessions: [{ sessionId: 'worker' }] } };
}

test('an Open session link in a hive opens the Inspect overlay, and closing it keeps the hive and topic', t => {
  const { ui, mounted, graph } = setup(t);
  ui.openThreadFor('cell', 'thr_topic');
  const event = fire(sessionReference(graph, { sessionId: 'worker', label: 'Open session' }), 'click');
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(mounted, ['worker']);
  assert.equal(ui.inspecting(), 'worker');
  ui.closeInspector();
  assert.equal(ui.inspecting(), null);
  assert.equal(ui.cellId(), 'cell');
  assert.equal(ui.openThread('cell'), 'thr_topic');
});



for (const [name, opts] of [['no hive is open', { cellOpen: false }], ['the board cannot mount a session', { mountSession: false }]]) test(`an Open session link navigates to the session when ${name}`, t => {
  const { mounted, graph } = setup(t, opts);
  const event = fire(sessionReference(graph, { sessionId: 'worker' }), 'click');
  assert.equal(event.defaultPrevented, false);
  assert.deepEqual(mounted, []);
});
