import test from 'node:test';
import assert from 'node:assert/strict';
import { beadTile, primaryKind, markWords, legend } from '../public/cell-view.js';
import { cellMetrics } from '../public/cell-metrics.js';
import { primaryMark, renderHexMap } from '../public/hex-grid.js';
import { refreshWaitingMenu, waitingSection } from '../public/waiting-view.js';
import { childrenMap } from '../public/model.js';
import { createOptimistic } from '../public/optimistic.js';
import { installDom, walk, fire } from './helpers/dom.mjs';

const URL = 'https://github.com/example/repo/pull/7';
const HEAD = 'a'.repeat(40);

function fixture() {
  const bead = { id: 'work', parentId: 'root', title: 'Ship change', status: 'in_progress', kind: 'work', reviewState: 'approved' };
  const cell = { id: 'cell', enabled: true, taskId: 'task', rootBeadId: 'root', queenSessionId: 'queen', bindings: [], requests: {}, pullRequests: [] };
  const hive = { cells: { cell }, beads: { root: { id: 'root', kind: 'goal', title: 'Goal' }, work: bead }, edges: [] };
  const drafts = new Map();
  const ui = {
    draftFor: key => drafts.get(key) || '', setDraftFor: (key, value) => drafts.set(key, value), draftRev: () => 0, clearDraftIf: key => drafts.delete(key),
    setForm() {}, inspect() {}, cellId: () => 'cell',
  };
  const sent = [];
  const ctx = { hive, graph: { sessions: [{ sessionId: 'queen', status: 'idle' }] }, api: {}, ui, busy: () => false, notice() {}, send: (frame, opts) => sent.push({ frame, opts }) };
  const tile = () => beadTile({ ...ctx }, bead, { cellId: 'cell', x: 0, y: 0, layout: { groupHeads: [], parentHead: {}, halo: {}, rootId: 'root' } }, childrenMap(hive.beads));
  const ask = (patch = {}) => {
    cell.requests.merge = {
      id: 'merge', cellId: 'cell', audience: 'human', state: 'open', kind: 'approval', beadId: 'work', threadId: 'topic', messageId: 'm1', revision: 1, routeRevision: 1, contentRevision: 1,
      title: 'Merge PR #7?', body: 'Approved at the pinned head.', subjectPin: { kind: 'pr', url: URL, revision: HEAD },
      options: [{ id: 'merge', label: 'Merge' }, { id: 'hold', label: "Don't merge yet" }], ...patch,
    };
  };
  return { bead, cell, ctx, tile, ask, sent };
}

test('an approved cell with an open merge approval reads as waiting on your merge decision', () => {
  const f = fixture();
  assert.equal(f.tile().mark.kind, 'approved');
  assert.match(f.tile().mark.title, /not waiting on you/);
  f.ask();
  const t = f.tile();
  assert.deepEqual(t.marks.map(m => m.kind), ['merge']);
  assert.equal(t.marks[0].count, 1);
  assert.equal(typeof t.marks[0].onMark, 'function');
  for (const words of [t.title, t.ariaLabel, t.marks[0].title]) assert.match(words, /waiting for your merge decision/);
  assert.match(t.marks[0].title, /Merge PR #7\?/);
  assert.equal(cellMetrics({ ...f.ctx }, f.cell).needs, 1);
});

test('only open PR-pinned approvals on approved work become merge marks', () => {
  for (const [patch, beadPatch, expected] of [
    [{ kind: 'decision' }, {}, 'person'],
    [{ subjectPin: null }, {}, 'person'],
    [{}, { reviewState: 'stale' }, 'person'],
    [{}, { reviewState: 'in_review' }, 'person'],
    [{ state: 'answered', delivery: { state: 'delivered' } }, {}, 'approved'],
    [{ state: 'answered', delivery: { state: 'failed' } }, {}, 'person'],
  ]) {
    const f = fixture();
    Object.assign(f.bead, beadPatch);
    f.ask(patch);
    assert.equal(f.tile().marks[0].kind, expected, JSON.stringify([patch, beadPatch]));
  }
});

test('other input keeps the person mark first and adds the merge mark beside it', () => {
  const f = fixture();
  f.ask();
  f.cell.requests.other = { id: 'other', cellId: 'cell', audience: 'human', state: 'open', kind: 'question', beadId: 'work', title: 'Pick a name' };
  const t = f.tile();
  assert.deepEqual(t.marks.map(m => [m.kind, m.count]), [['person', 1], ['merge', 1]]);
  assert.equal(cellMetrics({ ...f.ctx }, f.cell).needs, 2);
  assert.equal(primaryKind(f.bead, [], [], 0, null, 1), 'merge');
  assert.equal(primaryKind(f.bead, [], ['needs'], 0, null, 1), 'person');
  assert.equal(primaryKind({ ...f.bead, status: 'closed', outcome: 'done' }, [], [], 0, null, 1), 'done');
});

test('the merge mark is a filled red rocket and both rockets are in the legend', t => {
  installDom(t);
  const merge = walk(primaryMark('merge', markWords('merge')));
  assert.ok(merge.some(n => n.attributes.class === 'hive-pm-bg'));
  assert.equal(merge[0].attributes.class, 'hive-pm hive-pm-merge');
  assert.ok(!walk(primaryMark('approved', markWords('approved'))).some(n => n.attributes.class === 'hive-pm-bg'));
  const key = legend(false).textContent;
  assert.match(key, /waiting for your merge decision \(click to answer\)/);
  assert.match(key, /delivery in progress, not waiting on you/);
  assert.match(legend(false).childNodes.find(n => n.attributes?.class === 'hive-legend-item hive-legend-marks').attributes.title, /red rocket/);
});

test('clicking the merge mark answers the pending approval in place', t => {
  dialogSetup(t);
  const previous = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  t.after(() => { globalThis.requestAnimationFrame = previous; });
  const f = fixture();
  const forms = new Map(), notices = [];
  Object.assign(f.ctx.ui, { form: k => forms.get(k) ?? null, setForm: (k, v) => forms.set(k, v), dropForm: k => forms.delete(k) });
  f.ctx.notice = (text, opts) => notices.push({ text, ...opts });
  f.ask();
  const map = renderHexMap({ viewKey: 'merge-click', size: 90, items: [f.tile()], bounds: { x: -90, y: -90, w: 180, h: 180 } }).el;
  document.body.append(map);
  const mark = walk(map).find(n => n.attributes.class?.startsWith('hive-pm hive-pm-merge'));
  assert.ok(mark, 'merge mark rendered');
  fire(mark, 'click');
  const dialog = walk(document.body).find(n => n.tagName === 'dialog');
  assert.ok(dialog?.open, 'waiting dialog opened');
  assert.match(dialog.textContent, /Merge PR #7\?/);
  const buttons = walk(dialog).filter(n => n.tagName === 'button');
  assert.ok(buttons.some(b => /Don't merge yet/.test(b.textContent)));
  const merge = buttons.find(b => b.attributes['data-focus-key'] === 'request-option:merge:merge');
  assert.ok(merge, 'Merge option rendered');
  fire(merge, 'click');
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].frame.type, 'hive-request-answer');
  assert.equal(f.sent[0].frame.request_id, 'merge');
  assert.equal(f.sent[0].frame.option_id, 'merge');
  f.sent[0].opts.onReply({ ok: true });
  assert.deepEqual(notices, [], 'no success toast');
  f.cell.requests.merge = { ...f.cell.requests.merge, state: 'answered', delivery: { state: 'delivered' }, revision: 2 };
  refreshWaitingMenu({ ...f.ctx, hive: { ...f.ctx.hive } });
  assert.equal(dialog.open, true, 'the last answered item leaves its result in the dialog');
  const status = walk(dialog).find(n => n.attributes?.class === 'hive-muted hive-waiting-result');
  assert.equal(status.attributes.role, 'status');
  assert.equal(status.textContent, 'Answer saved.');
  assert.ok(!/Merge PR #7\?/.test(dialog.textContent), 'the answered request has left the list');
  forms.set('waiting-result:menu', { text: 'Answer saved.', at: Date.now() - 3 * 60 * 1000 });
  refreshWaitingMenu({ ...f.ctx, hive: { ...f.ctx.hive } });
  assert.equal(dialog.open, false, 'once the result is stale, the empty dialog closes');
});

test('the last merge request keeps the dialog open from the click, through the reply, with real optimistic state', t => {
  dialogSetup(t);
  for (const outcome of ['saved', 'refused']) {
    const f = fixture();
    const forms = new Map(), notices = [];
    Object.assign(f.ctx.ui, { form: k => forms.get(k) ?? null, setForm: (k, v) => { forms.set(k, v); refresh(); }, dropForm: k => forms.delete(k) });
    f.ctx.notice = (text, opts) => notices.push({ text, ...opts });
    const refresh = () => refreshWaitingMenu({ ...f.ctx, hive: optimistic.apply(f.ctx.hive) });
    const optimistic = createOptimistic({ onChange: refresh });
    f.ctx.optimistic = optimistic;
    f.ask();
    f.tile().marks[0].onMark(null);
    const dialog = walk(document.body).filter(n => n.tagName === 'dialog').at(-1);
    const status = () => walk(dialog).find(n => n.attributes?.class === 'hive-muted hive-waiting-result')?.textContent;
    fire(walk(dialog).find(n => n.attributes['data-focus-key'] === 'request-option:merge:merge'), 'click');
    assert.equal(dialog.open, true, `${outcome}: the optimistic answer does not close the dialog`);
    assert.equal(status(), 'Sending your answer…');
    assert.ok(!/Merge PR #7\?/.test(dialog.textContent), 'the answered request has left the list');
    if (outcome === 'saved') {
      f.sent[0].opts.onReply({ ok: true });
      assert.equal(dialog.open, true);
      assert.equal(status(), 'Answer saved.');
      assert.deepEqual(notices, []);
    } else {
      f.sent[0].opts.onReply({ ok: false, error: 'This request changed.' });
      assert.equal(dialog.open, true);
      assert.match(dialog.textContent, /Merge PR #7\?/, 'a refused answer brings the request back');
      assert.match(dialog.textContent, /Not saved: This request changed\./);
      assert.equal(status(), '');
      assert.deepEqual(notices.map(n => [n.text, n.severity]), [['This request changed.', 'error']]);
    }
    dialog.close();
  }
});

test('the Details waiting section keeps a merge answer\'s result after the request leaves it', t => {
  installDom(t);
  const f = fixture();
  const forms = new Map(), notices = [];
  Object.assign(f.ctx.ui, { form: k => forms.get(k) ?? null, setForm: (k, v) => forms.set(k, v) });
  f.ctx.notice = (text, opts) => notices.push({ text, ...opts });
  f.ask();
  const section = () => waitingSection({ ...f.ctx }, f.bead);
  const dismiss = walk(section()).find(n => n.tagName === 'button' && n.attributes['data-focus-key'] === 'request-dismiss:merge');
  fire(dismiss, 'click');
  f.sent[0].opts.onReply({ ok: true });
  f.cell.requests.merge = { ...f.cell.requests.merge, state: 'resolved', resolution: { reason: 'dismissed', by: 'human' }, revision: 2 };
  const after = section();
  assert.ok(after, 'the section stays to say what happened');
  assert.match(after.textContent, /Waiting for you \(0\)/);
  assert.equal(walk(after).find(n => n.attributes?.class === 'hive-muted hive-waiting-result').textContent, 'Request dismissed.');
  assert.deepEqual(notices, []);
  forms.set('waiting-result:bead:work', { text: 'Request dismissed.', at: Date.now() - 3 * 60 * 1000 });
  assert.equal(section(), null);
});

function dialogSetup(t) {
  const doc = installDom(t);
  const proto = Object.getPrototypeOf(doc.body);
  const added = ['getBoundingClientRect', 'closest'].filter(k => !proto[k]);
  proto.getBoundingClientRect ||= () => ({ left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 });
  const has = (n, attr) => n.attributes?.[attr] !== undefined || (attr.startsWith('data-') && n.dataset?.[attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] !== undefined);
  proto.closest ||= function (selector) {
    const attr = selector.match(/^\[([\w-]+)\]$/)[1];
    for (let n = this; n; n = n.parentElement) if (has(n, attr)) return n;
    return null;
  };
  const query = proto.querySelectorAll;
  proto.querySelectorAll = function (selector) {
    const attr = selector.match(/^\[(data-[\w-]+)\]$/)?.[1];
    return attr ? walk(this).slice(1).filter(n => has(n, attr)) : query.call(this, selector);
  };
  const globals = { window: globalThis.window, CSS: globalThis.CSS };
  t.after(() => { Object.assign(globalThis, globals); for (const k of added) delete proto[k]; proto.querySelectorAll = query; });
  globalThis.window ||= { innerWidth: 1000, innerHeight: 800 };
  globalThis.CSS ||= { escape: String };
}

test('a PR-pinned approval on unapproved work stays in the person menu across refreshes', t => {
  dialogSetup(t);
  const f = fixture();
  f.bead.reviewState = 'in_review';
  f.ask();
  const mark = f.tile().marks.find(m => m.kind === 'person');
  mark.onMark(null);
  const dialog = walk(document.body).find(n => n.tagName === 'dialog');
  assert.ok(dialog.open);
  refreshWaitingMenu({ ...f.ctx, hive: { ...f.ctx.hive } });
  assert.equal(dialog.open, true, 'refresh keeps the input item');
  assert.match(dialog.textContent, /Merge PR #7\?/);
});

test('reviewing a changed merge approval re-enables its options in the dialog', t => {
  dialogSetup(t);
  const forms = new Map();
  const f = fixture();
  Object.assign(f.ctx.ui, { form: k => forms.get(k) ?? null, setForm: (k, v) => forms.set(k, v) });
  f.ask();
  f.tile().marks[0].onMark(null);
  const dialog = walk(document.body).find(n => n.tagName === 'dialog');
  const option = () => walk(dialog).find(n => n.attributes['data-focus-key'] === 'request-option:merge:merge');
  assert.equal(option().attributes.disabled, undefined);
  f.cell.requests.merge = { ...f.cell.requests.merge, contentRevision: 2, revision: 2, body: 'Updated head.' };
  refreshWaitingMenu({ ...f.ctx, hive: { ...f.ctx.hive } });
  assert.equal(option().attributes.disabled, '');
  const review = walk(dialog).find(n => n.tagName === 'button' && n.textContent === 'Review current request');
  fire(review, 'click');
  refreshWaitingMenu({ ...f.ctx, hive: { ...f.ctx.hive } });
  assert.equal(option().attributes.disabled, undefined, 'options enabled after reviewing the change');
  fire(option(), 'click');
  assert.equal(f.sent.at(-1).frame.option_id, 'merge');
  assert.equal(f.sent.at(-1).frame.revision, 2);
});
