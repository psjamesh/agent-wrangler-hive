import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, byTag, fire } from './helpers/dom.mjs';
import { reorgScope, validatePlan, baseOf, isGhost } from '../public/reorganise-plan.js';
import { switcherState, reorganisedView, reorganisePanel, viewKey, formKey, canReorganise } from '../public/reorganise-view.js';

const node = (id, parentId, extra = {}) => ({ id, parentId, kind: 'work', status: 'open', title: id, ...extra });
const ws = (id, parentId, extra = {}) => node(id, parentId, { kind: 'workstream', ...extra });

function live() {
  const beads = { root: node('root', null, { kind: 'goal' }), head: ws('head', 'root', { title: 'Head' }), ui: ws('ui', 'head', { title: 'UI' }) };
  for (let i = 1; i <= 8; i += 1) beads[`c${i}`] = node(`c${i}`, i <= 4 ? 'ui' : 'head');
  return beads;
}

function session(beads, rounds = 1) {
  const scope = reorgScope(beads, 'head');
  const plan = (summary, clusters, ungrouped = []) => validatePlan(scope, { summary, clusters, ungrouped }).plan;
  const A = plan('By layer', [
    { id: 'ui', title: 'Interface', rationale: 'Screens', cells: ['c1', 'c2', 'c3', 'c4'] },
    { title: 'Server', rationale: 'Back end', cells: ['c5', 'c6', 'c7', 'c8'] },
  ]);
  const B = plan('Flat', [], scope.cells.map((c) => c.id));
  assert.ok(A && B);
  const list = Array.from({ length: rounds }, (_, i) => ({
    id: `r${i + 1}`, state: 'ready', base: baseOf(scope), proposals: { A, B },
    request: { id: `req${i + 1}`, state: 'open', expiresAt: Date.now() + 30 * 60000 },
  }));
  return { enabled: true, id: 'cell', rootBeadId: 'root', reorganise: { head: { headId: 'head', rounds: list } } };
}

function harness(t) {
  installDom(t);
  const forms = {}, sent = [], prefs = { open: false };
  const ui = {
    form: (k) => forms[k] || null, setForm: (k, v) => { forms[k] = v; }, patchForm: (k, p) => { forms[k] = { ...forms[k], ...p }; },
    reorgDetailsOpen: () => prefs.open, setReorgDetailsOpen: (on) => { prefs.open = on; },
  };
  return { forms, sent, prefs, ctx: { ui, busy: () => false, notice() {}, send: (m, o) => sent.push([m, o.onReply]) } };
}

test('Original draws the live cells; A and B draw a rebased proposal over them', () => {
  const beads = live();
  const cell = session(beads);
  assert.equal(switcherState({ ...cell, reorganise: {} }, null), null);
  const original = switcherState(cell, null);
  assert.equal(original.side, 'original');
  assert.equal(reorganisedView(beads, original), null);

  const a = reorganisedView(beads, { ...original, side: 'A' });
  const ghost = Object.keys(a.beads).find(isGhost);
  assert.ok(ghost);
  assert.equal(a.beads[ghost].title, 'Server');
  assert.equal(a.beads.c5.parentId, ghost);
  assert.equal(a.beads.ui.title, 'Interface');
  assert.ok(a.changed.has('c5') && a.changed.has('ui') && a.changed.has(ghost));
  assert.equal(beads.c5.parentId, 'head');
  assert.equal(beads.ui.title, 'UI');

  const b = reorganisedView(beads, { ...original, side: 'B' });
  assert.equal(b.beads.c1.parentId, 'head');
  assert.equal(Object.keys(b.beads).some(isGhost), false);
});

test('live changes during a comparison show in the A view, without locking the cells', () => {
  const beads = live();
  const cell = session(beads);
  const state = { ...switcherState(cell, null), side: 'A' };
  const edited = {
    ...beads,
    c5: { ...beads.c5, status: 'in_progress', assignee: 'aw:worker' },
    c6: { ...beads.c6, parentId: 'ui' },
    c9: node('c9', 'head'),
  };
  const view = reorganisedView(edited, state);
  assert.equal(view.live.ok, true, view.live.errors?.join(' '));
  assert.equal(view.beads.c5.assignee, 'aw:worker');
  assert.equal(view.beads.c6.parentId, 'ui');
  assert.ok(view.beads.c9);
  assert.equal(view.beads[view.beads.c9.parentId].title, 'Unsorted');
  assert.equal(view.live.changed, true);
});

test('a new round resets the switcher to Original, and the view key follows the flip', () => {
  const beads = live();
  const one = session(beads);
  const form = { headId: 'head', latestId: 'r1', roundId: 'r1', side: 'B' };
  assert.equal(switcherState(one, form).side, 'B');
  assert.deepEqual(viewKey(one, form), ['head', 'r1', 'B', 'r1', 'ready']);
  const two = session(beads, 2);
  const state = switcherState(two, form);
  assert.equal(state.side, 'original');
  assert.equal(state.round.id, 'r2');
  assert.equal(switcherState(two, { ...form, latestId: 'r2', roundId: 'r1', side: 'A' }).round.id, 'r1');
});

test('the switcher flips the view: Apply applies the side shown, and on Original the action is Cancel', (t) => {
  const f = harness(t);
  const beads = live();
  const cell = session(beads);
  const draw = () => reorganisePanel(f.ctx, cell, beads, switcherState(cell, f.forms[formKey('cell')]));
  const button = (panel, text) => byTag(panel, 'button').find((b) => b.textContent === text);
  let panel = draw();
  assert.equal(button(panel, 'Original').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(byTag(panel, 'button').map((b) => b.textContent), ['Original', 'Minimal change', 'Fresh regroup', 'i', 'Cancel']);
  assert.equal(button(panel, 'Apply'), undefined);
  assert.doesNotMatch(panel.textContent, /Choose by/);
  fire(button(panel, 'Fresh regroup'), 'click');
  panel = draw();
  assert.equal(button(panel, 'Fresh regroup').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(byTag(panel, 'button').map((b) => b.textContent), ['Original', 'Minimal change', 'Fresh regroup', 'i', 'Apply']);
  const apply = button(panel, 'Apply');
  assert.equal(apply.getAttribute('aria-label'), 'Apply fresh regroup');
  assert.match(apply.getAttribute('class'), /hive-btn-primary/);
  fire(apply, 'click');
  assert.deepEqual(f.sent.at(-1)[0], { cellId: 'cell', headId: 'head', type: 'hive-reorg-apply', roundId: 'r1', side: 'B' });
  f.sent.at(-1)[1]({ ok: true });
  assert.equal(f.forms[formKey('cell')], null);
});

test('Cancel on Original ends the comparison, and Stop stays while the first pair is drafted', (t) => {
  const f = harness(t);
  const beads = live();
  const cell = session(beads);
  f.ctx.ui.setForm(formKey('cell'), { headId: 'head', latestId: 'r1', roundId: 'r1', side: 'original' });
  const panel = reorganisePanel(f.ctx, cell, beads, switcherState(cell, f.forms[formKey('cell')]));
  const cancel = byTag(panel, 'button').find((b) => b.textContent === 'Cancel');
  assert.doesNotMatch(cancel.getAttribute('class'), /hive-btn-primary/);
  fire(cancel, 'click');
  assert.deepEqual(f.sent.at(-1)[0], { cellId: 'cell', headId: 'head', type: 'hive-reorg-cancel' });
  f.sent.at(-1)[1]({ ok: true });
  assert.equal(f.forms[formKey('cell')], null);

  const drafting = { ...cell, reorganise: { head: { headId: 'head', rounds: [{ id: 'r1', state: 'generating' }] } } };
  f.ctx.ui.setForm(formKey('cell'), { headId: 'head', side: 'original' });
  const waiting = reorganisePanel(f.ctx, drafting, beads, switcherState(drafting, f.forms[formKey('cell')]));
  assert.deepEqual(byTag(waiting, 'button').map((b) => b.textContent), ['i', 'Stop']);
  fire(byTag(waiting, 'button').find((b) => b.textContent === 'Stop'), 'click');
  assert.equal(f.sent.at(-1)[0].type, 'hive-reorg-cancel');
});

test('the overlay is the switcher and an info toggle; the details stay collapsed until it is opened', (t) => {
  const f = harness(t);
  const beads = live();
  const cell = session(beads);
  f.ctx.ui.setForm(formKey('cell'), { headId: 'head', latestId: 'r1', roundId: 'r1', side: 'A' });
  const draw = () => reorganisePanel(f.ctx, cell, beads, switcherState(cell, f.forms[formKey('cell')]));
  let panel = draw();
  const info = () => byTag(panel, 'button').find((b) => b.getAttribute('class')?.includes('hive-reorg-info'));
  assert.equal(info().getAttribute('aria-expanded'), 'false');
  assert.equal(byTag(panel, 'textarea').length, 0);
  assert.equal(byTag(panel, 'ul').length, 0);
  assert.doesNotMatch(panel.textContent, /By layer|Choose by|Interface \(4\)/);
  assert.deepEqual(byTag(panel, 'button').map((b) => b.textContent), ['Original', 'Minimal change', 'Fresh regroup', 'i', 'Apply']);

  fire(info(), 'click');
  assert.equal(f.prefs.open, true);
  panel = draw();
  assert.equal(info().getAttribute('aria-expanded'), 'true');
  assert.equal(info().getAttribute('aria-controls'), byTag(panel, 'div').find((d) => d.getAttribute('class') === 'hive-reorg-details').getAttribute('id'));
  assert.match(panel.textContent, /Minimal change: By layer/);
  assert.match(panel.textContent, /Interface \(4\) — Screens/);
  assert.match(panel.textContent, /Choose by .* \(\d+ min left\)\. If nothing is chosen, the cluster stays as it is\./);
  assert.equal(byTag(panel, 'textarea').length, 1);

  fire(info(), 'click');
  assert.equal(f.prefs.open, false);
  assert.equal(byTag(draw(), 'textarea').length, 0);
});

test('the details toggle is remembered by the board between loads', async () => {
  const { default: client, createUi } = await import('../public/client.js');
  const values = new Map();
  client.register({ api: { storage: { get: (k) => values.get(k), set: (k, v) => values.set(k, v), remove: (k) => values.delete(k) }, act: () => new Promise(() => {}) }, register() {}, onMessage() {} });
  assert.equal(createUi().reorgDetailsOpen(), false);
  createUi().setReorgDetailsOpen(true);
  assert.equal(createUi().reorgDetailsOpen(), true);
  createUi().setReorgDetailsOpen(false);
  assert.equal(createUi().reorgDetailsOpen(), false);
});

test('a drifted proposal warns and offers Regenerate, and Apply still uses the rebased version', (t) => {
  const f = harness(t);
  const beads = live();
  const cell = session(beads);
  const drifted = { ...beads, c5: { ...beads.c5, parentId: 'ui' }, c6: { ...beads.c6, parentId: 'ui' }, c9: node('c9', 'head') };
  f.ctx.ui.setForm(formKey('cell'), { headId: 'head', latestId: 'r1', roundId: 'r1', side: 'A' });
  const closed = reorganisePanel(f.ctx, cell, drifted, switcherState(cell, f.forms[formKey('cell')]));
  const info = byTag(closed, 'button').find((b) => b.getAttribute('class')?.includes('hive-reorg-info'));
  assert.match(info.getAttribute('class'), /is-attention/);
  assert.match(info.getAttribute('aria-label'), /needs attention/);
  f.prefs.open = true;
  const panel = reorganisePanel(f.ctx, cell, drifted, switcherState(cell, f.forms[formKey('cell')]));
  assert.match(panel.textContent, /The cluster changed since this proposal: applying it uses the rebased version, or Regenerate/);
  const regenerate = byTag(panel, 'button').find((b) => b.textContent === 'Regenerate');
  fire(regenerate, 'click');
  assert.equal(f.sent.at(-1)[0].type, 'hive-reorg-revise');
  const confirm = byTag(panel, 'button').find((b) => b.textContent === 'Apply');
  assert.equal(confirm.getAttribute('disabled'), null);
});

test('Apply is disabled while the shown proposal no longer fits', (t) => {
  const f = harness(t);
  const beads = live();
  const cell = session(beads);
  const gone = { ...beads, head: { ...beads.head, status: 'closed' } };
  f.ctx.ui.setForm(formKey('cell'), { headId: 'head', latestId: 'r1', roundId: 'r1', side: 'A' });
  const panel = reorganisePanel(f.ctx, cell, gone, switcherState(cell, f.forms[formKey('cell')]));
  const apply = byTag(panel, 'button').find((b) => b.textContent === 'Apply');
  assert.notEqual(apply.getAttribute('disabled'), null);
  assert.match(apply.getAttribute('title'), /no longer fits/);
});

test('Reorganise is offered only for a cluster with enough open work, or one already being reorganised', () => {
  const beads = live();
  const cell = { enabled: true, id: 'cell', rootBeadId: 'root' };
  assert.equal(canReorganise(cell, beads.head, beads), true);
  const small = { ...beads };
  delete small.c8; delete small.c7; delete small.c6;
  assert.equal(canReorganise(cell, small.head, small), false);
  assert.equal(canReorganise({ ...cell, reorganise: { head: { headId: 'head', rounds: [] } } }, small.head, small), true);
  assert.equal(canReorganise(cell, beads.root, beads), false);
  assert.equal(canReorganise({ ...cell, snapshot: {} }, beads.head, beads), false);
});
