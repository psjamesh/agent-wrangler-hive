import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { queenAgents, queenFrontRows, queenRatingsFor } from './helpers/agents.mjs';

const h = (tag, attrs, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(Boolean) });
const walk = (el) => el && typeof el === 'object' ? [el, ...el.children.flatMap(walk)] : [];
const strings = (el) => typeof el === 'string' ? [el] : el && typeof el === 'object' ? el.children.flatMap(strings) : [];
const widgets = fs.readFileSync(new URL('../public/widgets.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '').replace(/export /g, '');
const tierCode = fs.readFileSync(new URL('../public/queen-front.js', import.meta.url), 'utf8').replace(/export /g, '');
const scope = { h };
vm.createContext(scope);
vm.runInContext(tierCode + '\n' + widgets + '\nthis.fields = launchFields; this.summary = launchSummary; this.instructions = instructionsField; this.draft = launchDraft; this.queenLaunch = queenLaunch;', scope);
const api = { agents: () => [{ id: 'a', controls: { autoCompact: { presets: [100000, 500000] } } }, { id: 'b', controls: { autoCompact: { presets: [50000, 1000000] } } }] };
function fixture() {
  const forms = new Map();
  const sent = [];
  const ui = { form: (k) => forms.get(k), setForm: (k, v) => forms.set(k, v), patchForm: (k, v) => forms.set(k, { ...forms.get(k), ...v }) };
  return { ui, sent, api, busy: () => false, send: (m) => sent.push(m), graph: { tasks: { tasks: [{ id: 'task', name: 'Task' }] } }, hive: { cells: {} } };
}
const widgetScope = { h };
const model = fs.readFileSync(new URL('../public/model.js', import.meta.url), 'utf8').replace(/export /g, '');
vm.runInNewContext(model + '\nthis.sources = eligibleHandoverSources;', widgetScope);
const handoverCode = fs.readFileSync(new URL('../public/handover-fields.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '').replace(/export /g, '');
vm.runInNewContext(handoverCode + '\nthis.handoverFields = handoverFields; this.handoverError = handoverError;', Object.assign(widgetScope, { eligibleHandoverSources: widgetScope.sources }));
const extCode = fs.readFileSync(new URL('../public/ext-launch-fields.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '').replace(/export /g, '');
const extScope = { h, structuredClone };
vm.runInNewContext(extCode + '\nObject.assign(this, { extLaunchFields, readExtLaunch, validateExtLaunch, disposeExtLaunch, disposeAllExtLaunch, refreshExtLaunch });', extScope);
const dialogScope = { ...widgetScope, h, launchFields: scope.fields, launchSummary: scope.summary, launchDraft: scope.draft, queenLaunch: scope.queenLaunch, weakQueen: () => null, instructionsField: scope.instructions, sessionsInTask: () => [{ sessionId: 'existing' }], sessionLabel: () => 'Existing', extLaunchFields: extScope.extLaunchFields, readExtLaunch: extScope.readExtLaunch, validateExtLaunch: extScope.validateExtLaunch, disposeExtLaunch: extScope.disposeExtLaunch };
const dialogCode = fs.readFileSync(new URL('../public/cell-dialog.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '').replace(/export /g, '');
const { open, draw } = vm.runInNewContext(dialogCode + '\n({ open: openCellDialog, draw: cellDialog })', dialogScope);
const control = (tree, key) => walk(tree).find((el) => el.attrs?.['data-focus-key'] === key);
for (const mode of ['new', 'adopt']) test(`${mode} hive Change shows the queen's launch settings under the Queen row and focuses the first`, () => {
  const f = fixture(); open(f.ui, mode, 'open');
  f.ui.patchForm('cell-dialog', { name: 'Hive', taskId: 'task' });
  let tree = draw(f);
  assert.equal(control(tree, 'launch-agent'), undefined);
  const change = control(tree, 'dialog-queen-change');
  assert.equal(change.attrs['aria-expanded'], 'false');
  const focused = [];
  const first = { focus: () => focused.push('first') };
  const frames = [];
  dialogScope.requestAnimationFrame = (fn) => frames.push(fn);
  dialogScope.document = { getElementById: (id) => (id === change.attrs['aria-controls'] ? { querySelector: () => first } : null) };
  change.attrs.onclick();
  frames.forEach((fn) => fn());
  assert.deepEqual(focused, ['first']);
  tree = draw(f);
  assert.equal(f.ui.form('cell-dialog').more, undefined);
  assert.equal(control(tree, 'dialog-queen-change').attrs['aria-expanded'], 'true');
  const row = walk(tree).find((el) => el.attrs?.class === 'hive-queen-summary');
  const siblings = walk(tree).find((el) => el.children.includes(row)).children;
  const settings = siblings[siblings.indexOf(row) + 1];
  assert.equal(settings.attrs.id, change.attrs['aria-controls']);
  for (const key of ['launch-agent', 'launch-auto-compact', 'launch-cwd']) assert(walk(settings).includes(control(tree, key)));
  const more = control(tree, 'hive-dialog-more-toggle');
  assert.equal(more.attrs['aria-expanded'], 'false');
  more.attrs.onclick();
  tree = draw(f);
  assert(control(tree, 'dialog-acceptance'));
  assert.equal(walk(tree).filter((el) => el.attrs?.['data-focus-key'] === 'launch-agent').length, 1);
  control(tree, 'dialog-queen-change').attrs.onclick();
  tree = draw(f);
  assert.equal(control(tree, 'launch-agent'), undefined);
  assert.deepEqual(focused, ['first']);
});
for (const mode of ['new', 'adopt']) test(`${mode} hive launch defaults to 250k and preserves human choices`, () => {
  const f = fixture(); open(f.ui, mode, 'open');
  f.ui.patchForm('cell-dialog', { queenOpen: true, name: 'Hive', taskId: 'task', queen: '__launch' });
  let tree = draw(f);
  const select = control(tree, 'launch-auto-compact');
  assert.equal(select.children.find((el) => el.attrs.selected)?.attrs.value, '250000');
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.equal(f.sent[0].queen.autoCompactTokens, 250000);
  for (const value of ['500000', '']) {
    f.ui.patchForm('cell-dialog', { pending: null });
    tree = draw(f);
    control(tree, 'launch-auto-compact').attrs.onchange({ target: { value } });
    tree = draw(f);
    walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
    assert.equal(f.sent.at(-1).queen.autoCompactTokens, value ? Number(value) : undefined);
  }
});
test('existing tasks always launch a fresh queen with optional scoped handover', () => {
  const f = fixture(); open(f.ui, 'adopt', 'open');
  f.hive.handoverSources = [{ sessionId: 'source', name: 'Source', taskId: 'task', taskName: 'Task' }, { sessionId: 'cross', name: 'Cross', taskId: 'other', taskName: 'Other' }];
  f.ui.patchForm('cell-dialog', { taskId: 'task', more: true });
  let tree = draw(f);
  assert.equal(control(tree, 'dialog-queen'), undefined);
  const source = control(tree, 'handover-source');
  assert.equal(source.children.filter(el => el.tag === 'option').length, 2);
  source.attrs.onchange({ target: { value: 'source' } });
  tree = draw(f);
  assert.equal(control(tree, 'handover-archive').attrs.checked, true);
  control(tree, 'handover-archive').attrs.onchange({ target: { checked: false } });
  tree = draw(f);
  walk(tree).find(el => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.equal(f.sent[0].queen.handoverSourceSessionId, 'source');
  assert.equal(f.sent[0].queen.archiveSourceAfterHandover, false);
  assert.equal(f.sent[0].queenSessionId, undefined);
});
test('new hive lists cross-task context and stale selection keeps choices without sending', () => {
  const f = fixture(); open(f.ui, 'new', 'open');
  f.hive.handoverSources = [{ sessionId: 'cross', name: 'Context', taskId: 'other', taskName: 'Other' }];
  f.ui.patchForm('cell-dialog', { name: 'Hive' });
  let tree = draw(f);
  control(tree, 'handover-source').attrs.onchange({ target: { value: 'cross' } });
  tree = draw(f);
  walk(tree).find(el => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.equal(f.sent[0].queen.handoverSourceSessionId, 'cross');
  f.ui.patchForm('cell-dialog', { pending: null }); f.hive.handoverSources = [];
  tree = draw(f);
  walk(tree).find(el => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.equal(f.sent.length, 1); assert.match(f.ui.form('cell-dialog').error, /source/i);
  assert.equal(f.ui.form('cell-dialog').handoverSourceSessionId, 'cross');
});
test('Hive queen popover new queen defaults to 250k and supports changing agent and threshold', () => {
  const source = fs.readFileSync(new URL('../public/cell-view.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function queenBar('), source.indexOf('\nconst LAUNCH_TEXT'));
  const queenBar = vm.runInNewContext(code + '\nqueenBar', { ...dialogScope, launchState: () => null, sessionButton: () => h('span', {}, 'Current') });
  const f = fixture(), cell = { id: 'cell', taskId: 'task' };
  let tree = queenBar(f, cell);
  walk(tree).find((el) => el.tag === 'button').attrs.onclick();
  tree = queenBar(f, cell);
  assert.equal(control(tree, 'launch-auto-compact').children.find((el) => el.attrs.selected)?.attrs.value, '250000');
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.equal(f.sent.at(-1).autoCompactTokens, 250000);
  control(tree, 'launch-agent').attrs.onchange({ target: { value: 'b' } });
  assert.equal(f.ui.form('launch:cell').autoCompactTokens, 250000);
  tree = queenBar(f, cell);
  control(tree, 'launch-auto-compact').attrs.onchange({ target: { value: '' } });
  tree = queenBar(f, cell);
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.equal(f.sent.at(-1).autoCompactTokens, undefined);
});

test('replacement preselects current queen and clearing source archives nobody', () => {
  const source = fs.readFileSync(new URL('../public/cell-view.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function queenBar('), source.indexOf('\nconst LAUNCH_TEXT'));
  const queenBar = vm.runInNewContext(code + '\nqueenBar', { ...dialogScope, launchState: () => null, sessionButton: () => h('span', {}, 'Current') });
  const f = fixture(), cell = { id: 'cell', taskId: 'task', queenSessionId: 'old' };
  f.hive.handoverSources = [{ sessionId: 'old', name: 'Old', taskId: 'task', taskName: 'Task' }];
  let tree = queenBar(f, cell);
  walk(tree).find(el => el.tag === 'button' && el.children.includes('Launch a new queen…')).attrs.onclick();
  tree = queenBar(f, cell);
  assert.equal(control(tree, 'handover-source').children.find(el => el.attrs.selected).attrs.value, 'old');
  assert.equal(control(tree, 'handover-archive').attrs.checked, true);
  const setForm = f.ui.setForm;
  f.ui.setForm = (key, value) => { setForm(key, value); tree = queenBar(f, cell); };
  control(tree, 'handover-source').attrs.onchange({ target: { value: '' } });
  assert.equal(control(tree, 'handover-archive'), undefined);
  assert(walk(tree).some(el => el.children.some(c => typeof c === 'string' && c.includes('archives nobody'))));
  walk(tree).find(el => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.equal(f.sent.at(-1).handoverSourceSessionId, '');
});

const plainOf = (v) => JSON.parse(JSON.stringify(v));
function extFields(ext = { accounts: { profile: 'second' } }) {
  const calls = { mounts: [], updates: [], unmounts: 0 };
  let message = null;
  const dispatchFields = {
    mount(el, ctx, opts) {
      calls.mounts.push({ el, ctx, opts });
      return {
        read: () => ({ model: 'ignored', ext: { ...ext, hive: { launchId: 'forged' } } }),
        validate: () => message,
        update: (ctx, graph) => calls.updates.push({ ctx, graph }),
        unmount: () => { calls.unmounts += 1; },
      };
    },
  };
  return { calls, dispatchFields, block: (m) => { message = m; } };
}

test('new hive hosts other extensions\' launch fields once and sends only their ext slices', () => {
  extScope.disposeAllExtLaunch();
  const x = extFields();
  const f = fixture(); f.api = { ...api, dispatchFields: x.dispatchFields };
  f.boardGraph = { accounts: { list: [{ id: 'second' }] } };
  open(f.ui, 'new', 'open');
  f.ui.patchForm('cell-dialog', { name: 'Hive' });
  let tree = draw(f);
  const host = x.calls.mounts[0].el;
  assert(walk(tree).includes(host));
  assert.equal(x.calls.mounts[0].ctx.draft.agent, 'a');
  assert.equal(x.calls.mounts[0].opts.saved, null);
  assert.deepEqual(plainOf(x.calls.updates.at(-1).graph), { accounts: { list: [{ id: 'second' }] } });
  tree = draw(f);
  assert.equal(x.calls.mounts.length, 1);
  assert.equal(x.calls.updates.length, 1);
  f.ui.patchForm('cell-dialog', { agent: 'b' });
  tree = draw(f);
  assert(walk(tree).includes(host));
  assert.equal(x.calls.updates.at(-1).ctx.draft.agent, 'b');
  x.block('Account "Second" cannot run Claude');
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.equal(f.sent.length, 0);
  assert.match(f.ui.form('cell-dialog').error, /cannot run Claude/);
  x.block(null);
  tree = draw(f);
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.deepEqual(plainOf(f.sent[0].queen.ext), { accounts: { profile: 'second' } });
  assert.equal(f.sent[0].queen.model, undefined);
  assert.equal(f.sent[0].queen.agent, 'b');
  extScope.disposeExtLaunch('cell-dialog');
  assert.equal(x.calls.unmounts, 1);
});

test('without the host dispatch field API the launch sends no ext and the stored settings stay', () => {
  extScope.disposeAllExtLaunch();
  const f = fixture(); open(f.ui, 'new', 'open');
  f.ui.patchForm('cell-dialog', { name: 'Hive' });
  const tree = draw(f);
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.equal(f.sent[0].queen.ext, undefined);
  assert.equal(f.sent[0].queen.agent, 'a', 'the launch uses the agent the form shows');
});

test('a queen relaunch offers the hive\'s saved settings and sends the dialog\'s ext slices', () => {
  extScope.disposeAllExtLaunch();
  const x = extFields({ accounts: { profile: null } });
  const source = fs.readFileSync(new URL('../public/cell-view.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function queenBar('), source.indexOf('\nconst LAUNCH_TEXT'));
  const queenBar = vm.runInNewContext(code + '\nqueenBar', { ...dialogScope, launchState: () => null, sessionButton: () => h('span', {}, 'Current') });
  const f = fixture(); f.api = { ...api, dispatchFields: x.dispatchFields };
  const cell = { id: 'cell', taskId: 'task', sessionExt: { accounts: { profile: 'second' } } };
  let tree = queenBar(f, cell);
  walk(tree).find((el) => el.tag === 'button').attrs.onclick();
  tree = queenBar(f, cell);
  assert.deepEqual(plainOf(x.calls.mounts[0].opts.saved), { accounts: { profile: 'second' } });
  assert.equal(x.calls.mounts[0].ctx.mode, 'hive-queen');
  assert(walk(tree).some((el) => el.children.some((c) => typeof c === 'string' && c.includes('replaces them'))));
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.deepEqual(plainOf(f.sent.at(-1).ext), { accounts: { profile: null } });
  extScope.disposeAllExtLaunch();
});

test('open launch forms get board graph updates without remounting, except while the human is using them', () => {
  extScope.disposeAllExtLaunch();
  const x = extFields();
  const f = fixture(); f.api = { ...api, dispatchFields: x.dispatchFields };
  open(f.ui, 'new', 'open');
  f.ui.patchForm('cell-dialog', { name: 'Hive' });
  f.boardGraph = { accounts: { list: [] } };
  draw(f);
  const host = x.calls.mounts[0].el;
  const next = { accounts: { list: [{ id: 'second' }] } };
  extScope.refreshExtLaunch(next, null);
  assert.equal(x.calls.updates.at(-1).graph, next);
  assert.equal(x.calls.updates.at(-1).ctx.draft.agent, 'a');
  const count = x.calls.updates.length;
  extScope.refreshExtLaunch(next, null);
  assert.equal(x.calls.updates.length, count);
  host.contains = (el) => el === 'inside';
  extScope.refreshExtLaunch({ accounts: { list: [] } }, 'inside');
  assert.equal(x.calls.updates.length, count);
  const later = { accounts: { list: [{ id: 'third' }] } };
  f.boardGraph = later;
  draw(f);
  assert.equal(x.calls.updates.at(-1).graph, later);
  assert.equal(x.calls.mounts.length, 1);
  extScope.disposeAllExtLaunch();
});

test('a graph-only board update reaches an open form through the view update without a render or remount', () => {
  extScope.disposeAllExtLaunch();
  const x = extFields();
  const f = fixture(); f.api = { ...api, dispatchFields: x.dispatchFields };
  open(f.ui, 'new', 'open');
  f.ui.patchForm('cell-dialog', { name: 'Hive' });
  f.boardGraph = { accounts: { list: [{ id: 'first' }] } };
  draw(f);
  const client = fs.readFileSync(new URL('../public/client.js', import.meta.url), 'utf8');
  const start = client.indexOf('  update(el, session, graph) {');
  const updateCode = client.slice(start, client.indexOf('  unmount(el)', start));
  let renders = 0;
  const state = { api: { state: () => null }, history: [], ui: { retryRelations: () => false } };
  const update = vm.runInNewContext(`({${updateCode}}).update`, { state, settlePlacements() {}, rerender: () => renders++, refreshExtLaunch: extScope.refreshExtLaunch });
  const second = { sessions: [], accounts: { list: [{ id: 'second' }] } };
  update({}, null, second);
  assert.equal(x.calls.updates.at(-1).graph, second);
  assert.equal(plainOf(x.calls.updates.at(-1).ctx.draft).agent, 'a');
  assert.equal(x.calls.mounts.length, 1);
  assert.equal(x.calls.unmounts, 0);
  extScope.disposeAllExtLaunch();
  assert.equal(x.calls.unmounts, 1);
  update({}, null, { sessions: [], accounts: { list: [] } });
  assert.equal(x.calls.updates.at(-1).graph, second, 'a disposed host gets no further updates');
});

test('a graph held back while a field has focus is applied on focus out and before validation or read', () => {
  extScope.disposeAllExtLaunch();
  const x = extFields();
  const listeners = {};
  const f = fixture();
  f.api = { ...api, dispatchFields: { mount(el, ctx, opts) { el.addEventListener = (type, fn) => { listeners[type] = fn; }; el.contains = (n) => n === 'inside'; return x.dispatchFields.mount(el, ctx, opts); } } };
  open(f.ui, 'new', 'open');
  f.ui.patchForm('cell-dialog', { name: 'Hive' });
  f.boardGraph = { accounts: { list: [{ id: 'first' }] } };
  const tree = draw(f);
  const second = { accounts: { list: [{ id: 'second' }] } };
  extScope.refreshExtLaunch(second, 'inside');
  assert.notEqual(x.calls.updates.at(-1).graph, second, 'not rebuilt while in use');
  listeners.focusout({ relatedTarget: 'inside' });
  assert.notEqual(x.calls.updates.at(-1).graph, second, 'focus moving within the host keeps it pending');
  listeners.focusout({ relatedTarget: 'launch-button' });
  assert.equal(x.calls.updates.at(-1).graph, second);
  const third = { accounts: { list: [{ id: 'third' }] } };
  extScope.refreshExtLaunch(third, 'inside');
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.equal(x.calls.updates.at(-1).graph, third, 'submit validates and reads against the newest graph');
  assert.equal(x.calls.mounts.length, 1);
  extScope.disposeAllExtLaunch();
});

const tierApi = { agents: () => queenAgents() };
const queenRatings = queenRatingsFor([...queenFrontRows(), { agent: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh', quality: 70, usd: 3, minutes: 30 }]);
const tierFixture = () => { const f = fixture(); return { ...f, api: tierApi, hive: { ...f.hive, queenRatings } }; };
const selected = (tree, key) => control(tree, key)?.children.find((el) => el.attrs.selected)?.attrs.value;
const optionValues = (tree, key) => control(tree, key).children.map((el) => el.attrs.value);
for (const mode of ['new', 'adopt']) test(`${mode} hive queen pre-selects the best measured setting and keeps an explicit weaker model`, () => {
  const f = tierFixture(); open(f.ui, mode, 'open');
  f.ui.patchForm('cell-dialog', { name: 'Hive', taskId: 'task' });
  let tree = draw(f);
  assert.match(strings(walk(tree).find((el) => el.attrs?.class === 'hive-queen-summary')).join(' '), /Claude · opus · medium effort/);
  f.ui.patchForm('cell-dialog', { queenOpen: true });
  tree = draw(f);
  assert.equal(selected(tree, 'launch-model'), 'opus');
  assert.equal(selected(tree, 'launch-effort'), 'medium');
  assert.match(strings(control(tree, 'launch-model').children.find((el) => el.attrs.selected)).join(''), /queen default, quality 55/);
  assert(!optionValues(tree, 'launch-model').includes(''));
  assert(!optionValues(tree, 'launch-effort').includes(''));
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.deepEqual([f.sent[0].queen.agent, f.sent[0].queen.model, f.sent[0].queen.effort], ['claude', 'opus', 'medium']);
  f.ui.patchForm('cell-dialog', { pending: null });
  control(tree, 'launch-model').attrs.onchange({ target: { value: 'sonnet' } });
  tree = draw(f);
  assert.equal(selected(tree, 'launch-model'), 'sonnet');
  assert(optionValues(tree, 'launch-effort').includes(''));
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.deepEqual([f.sent[1].queen.model, f.sent[1].queen.effort], ['sonnet', undefined]);
});
test('switching the queen agent resets model and effort to the new agent default', () => {
  const f = tierFixture(); open(f.ui, 'new', 'open');
  f.ui.patchForm('cell-dialog', { name: 'Hive', queenOpen: true, model: 'sonnet', effort: 'medium' });
  let tree = draw(f);
  control(tree, 'launch-agent').attrs.onchange({ target: { value: 'codex' } });
  tree = draw(f);
  assert.equal(selected(tree, 'launch-model'), 'gpt-6.1-sol');
  assert.equal(selected(tree, 'launch-effort'), 'xhigh');
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.deepEqual([f.sent[0].queen.agent, f.sent[0].queen.model, f.sent[0].queen.effort], ['codex', 'gpt-6.1-sol', 'xhigh']);
  f.ui.patchForm('cell-dialog', { pending: null });
  control(tree, 'launch-agent').attrs.onchange({ target: { value: 'gemini' } });
  tree = draw(f);
  assert.equal(selected(tree, 'launch-model'), undefined);
  assert(optionValues(tree, 'launch-model').includes(''));
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.deepEqual([f.sent[1].queen.agent, f.sent[1].queen.model, f.sent[1].queen.effort], ['gemini', undefined, undefined]);
});
test('a new queen from the Queen popover pre-selects the best measured setting and keeps explicit choices', () => {
  const source = fs.readFileSync(new URL('../public/cell-view.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function queenBar('), source.indexOf('\nconst LAUNCH_TEXT'));
  const queenBar = vm.runInNewContext(code + '\nqueenBar', { ...dialogScope, launchState: () => null, sessionButton: () => h('span', {}, 'Current') });
  const f = tierFixture(), cell = { id: 'cell', taskId: 'task' };
  let tree = queenBar(f, cell);
  walk(tree).find((el) => el.tag === 'button').attrs.onclick();
  tree = queenBar(f, cell);
  assert.equal(selected(tree, 'launch-model'), 'opus');
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.deepEqual([f.sent.at(-1).agent, f.sent.at(-1).model, f.sent.at(-1).effort], ['claude', 'opus', 'medium']);
  control(tree, 'launch-model').attrs.onchange({ target: { value: 'haiku' } });
  tree = queenBar(f, cell);
  walk(tree).find((el) => el.tag === 'form').attrs.onsubmit({ preventDefault() {} });
  assert.deepEqual([f.sent.at(-1).model, f.sent.at(-1).effort], ['haiku', undefined]);
});
test('the Queen popover explains a weak queen without a new dialog', () => {
  const source = fs.readFileSync(new URL('../public/cell-view.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function queenBar('), source.indexOf('\nconst LAUNCH_TEXT'));
  const weak = { state: 'weak', marker: 'rated 42 vs 78', text: 'This queen runs sonnet at high effort, rated 42 against 78. Queens should run on a strong setting: Claude\'s best measured is 78 (Wrangler-bench).' };
  const queenBar = vm.runInNewContext(code + '\nqueenBar', { ...dialogScope, weakQueen: () => weak, launchState: () => null, sessionButton: () => h('span', {}, 'Current') });
  const note = walk(queenBar(tierFixture(), { id: 'cell', taskId: 'task', queenSessionId: 'q' })).find((el) => el.attrs?.class === 'hive-queen-model-note');
  assert.match(note.children.join(''), /rated 42 against 78\. Queens should run on a strong setting.*Launch a new queen to switch/);
  const unrated = { state: 'unrated', marker: 'not rated', text: 'This queen runs opusplan, which the host has not rated.' };
  const bar = vm.runInNewContext(code + '\nqueenBar', { ...dialogScope, weakQueen: () => unrated, launchState: () => null, sessionButton: () => h('span', {}, 'Current') });
  const plain = walk(bar(tierFixture(), { id: 'cell', taskId: 'task', queenSessionId: 'q' })).find((el) => el.attrs?.class?.startsWith('hive-queen-model-note'));
  assert.equal(plain.attrs.class, 'hive-queen-model-note is-unrated');
  assert.equal(plain.children.join(''), 'This queen runs opusplan, which the host has not rated.');
});
