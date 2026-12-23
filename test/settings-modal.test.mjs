import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installDom, walk, fire, press } from './helpers/dom.mjs';
import { h } from '../public/dom.js';
import { settingsButton, settingsModal } from '../public/settings-view.js';
import { hiveSettings, openQueenPopover } from '../public/cell-view.js';
import { disposeCellPopover, refreshCellPopover } from '../public/cell-popover.js';

function fixture(t, extra = {}) {
  t.after(() => disposeCellPopover());
  installDom(t);
  const previousCSS = globalThis.CSS;
  globalThis.CSS = { escape: value => value };
  t.after(() => { globalThis.CSS = previousCSS; });
  const oldFrame = globalThis.requestAnimationFrame;
  const frames = [];
  globalThis.requestAnimationFrame = fn => frames.push(fn);
  t.after(() => { globalThis.requestAnimationFrame = oldFrame; });
  const forms = new Map(), sent = [], writes = [];
  const cell = { id: 'c', enabled: true, rootBeadId: 'r', taskId: 't', ...extra };
  const root = { id: 'r', goal: 'Ship useful work', acceptance: 'People can use it', updatedAt: 'v1' };
  const settings = {};
  const ctx = {
    hive: { cells: { c: cell }, beads: { r: root }, launches: [] },
    graph: { sessions: [], tasks: { tasks: [{ id: 't', name: 'Example hive' }] } },
    bees: { slider: () => h('input', { type: 'range', 'aria-label': 'Number of bees' }), behaviourSlider: () => h('input', { type: 'range', 'aria-label': 'Bee behaviour' }) },
    ui: { form: k => forms.get(k), setForm: (k, v) => forms.set(k, v), patchForm: (k, p) => forms.set(k, { ...forms.get(k), ...p }), cellId: () => 'c' },
    send: (msg, options) => sent.push({ msg, options }), busy: () => false,
    api: { settings: Object.assign(() => settings, { set: async (key, value) => { writes.push([key, value]); settings[key] = value; } }) },
  };
  document.querySelector = selector => walk(document.body).find(el => el.getAttribute('data-focus-key') === selector.match(/data-focus-key="([^"]+)"/)?.[1]);
  const draw = (current = cell) => {
    document.body.replaceChildren(settingsButton(ctx, current), settingsModal(ctx, current, (leave, section) => hiveSettings(ctx, current, leave, section)) || h('span'));
    while (frames.length) frames.shift()();
    return document.body;
  };
  const key = k => walk(document.body).find(el => el.dataset.focusKey === k);
  const dialog = () => walk(document.body).find(el => el.getAttribute('role') === 'dialog');
  const button = text => walk(document.body).find(el => el.tagName === 'button' && el.textContent === text);
  const open = (current = cell) => { draw(current); key('open-settings').click(); draw(current); };
  return { ctx, cell, root, forms, sent, writes, draw, key, dialog, button, open };
}

test('cog opens labelled modal; tabs change content and preserve hive drafts', t => {
  const f = fixture(t);
  f.draw();
  assert.equal(f.key('open-settings').getAttribute('aria-label'), 'Settings');
  assert.equal(f.key('open-settings').children[0].tagName, 'svg');
  f.open();
  assert.equal(f.dialog().getAttribute('aria-modal'), 'true');
  assert.equal(f.dialog().getAttribute('aria-labelledby'), 'hive-settings-title');
  assert.equal(document.activeElement, f.key('settings-close'));
  assert.match(f.dialog().textContent, /How the queen works/);
  f.key('settings-section-hive-advanced').click(); f.draw();
  f.key('watchdog:c:workerMinutes').value = '15';
  fire(f.key('watchdog:c:workerMinutes'), 'input');
  f.key('settings-tab-all').click(); f.draw();
  assert.match(f.dialog().textContent, /Maximum active work items.*Pop up/s);
  assert.doesNotMatch(f.dialog().textContent, /Watchdog thresholds/);
  assert.equal(f.key('settings-tab-all').getAttribute('aria-selected'), 'true');
  press(f.key('settings-tab-all'), 'ArrowLeft'); f.draw();
  assert.equal(f.key('watchdog:c:workerMinutes').value, '15');
  assert.equal(document.activeElement, f.key('settings-tab-hive'));
  assert.equal(walk(f.dialog()).some(el => el.textContent === 'Info'), false);
});

test('Escape and Close return focus to the cog and Tab stays within the dialog', t => {
  const f = fixture(t); f.open();
  const dialog = f.dialog();
  const controls = walk(dialog).filter(el => ['button', 'input', 'select', 'textarea'].includes(el.tagName) && el.getAttribute('tabindex') !== '-1' && el.getAttribute('disabled') === null);
  dialog.querySelectorAll = () => controls;
  controls[0].focus();
  const back = press(dialog, 'Tab', { shiftKey: true, currentTarget: dialog });
  assert.equal(back.defaultPrevented, true);
  assert.equal(document.activeElement, controls.at(-1));
  press(dialog, 'Tab', { currentTarget: dialog });
  assert.equal(document.activeElement, controls[0]);
  press(dialog, 'Escape'); f.draw();
  assert.equal(f.dialog(), undefined);
  assert.equal(document.activeElement, f.key('open-settings'));
  f.open(); f.key('settings-close').click(); f.draw();
  assert.equal(f.dialog(), undefined);
  assert.equal(document.activeElement, f.key('open-settings'));
});

test('per-hive settings save and prevent closing across tabs while pending', t => {
  const f = fixture(t); f.open();
  f.key('settings-section-hive-advanced').click(); f.draw();
  const form = walk(f.dialog()).find(el => el.getAttribute('class') === 'hive-form hive-watchdog');
  fire(form, 'submit'); f.draw();
  assert.equal(f.sent[0].msg.type, 'hive-watchdog-settings');
  f.key('settings-tab-all').click(); f.draw();
  press(f.dialog(), 'Escape'); f.key('settings-close').click(); f.draw();
  assert.ok(f.dialog());
  assert.equal(f.key('settings-close').getAttribute('disabled'), '');
  f.sent[0].options.onReply({ ok: true }); f.draw();
  f.key('settings-tab-hive').click(); f.draw();
  assert.match(f.dialog().textContent, /Work monitoring settings saved/);
  f.key('settings-close').click(); f.draw();
  assert.equal(f.dialog(), undefined);
});

test('global saves prevent closing and successful saves persist', async t => {
  const f = fixture(t); f.open(null);
  assert.equal(f.key('settings-tab-hive'), undefined);
  let finish;
  f.ctx.api.settings.set = (key, value) => new Promise(resolve => { finish = () => { f.writes.push([key, value]); resolve(); }; });
  f.key('capacity-limit').value = '4'; fire(f.key('capacity-limit'), 'input');
  let form = walk(f.dialog()).find(el => el.getAttribute('id') === 'hive-capacity-editor');
  const saving = fire(form, 'submit');
  f.draw(null); press(f.dialog(), 'Escape'); f.draw(null);
  assert.ok(f.dialog());
  finish(); await new Promise(resolve => setImmediate(resolve)); f.draw(null);
  assert.deepEqual(f.writes, [['maxClaimedWork', 4]]);
  assert.match(f.dialog().textContent, /Active work limit saved/);
  assert.equal(saving.defaultPrevented, true);
  f.key('settings-close').click(); f.draw(null);
  assert.equal(document.activeElement, f.key('open-settings'));
});

test('retired hives retain reopening and snapshots only offer All hives settings', t => {
  const f = fixture(t, { enabled: false, retired: { outcome: 'done', summary: 'Shipped' } });
  f.open();
  f.key('settings-section-hive-lifecycle').click(); f.draw();
  assert.match(f.dialog().textContent, /Retired as done.*Shipped.*Reopen hive/s);
  assert.doesNotMatch(f.dialog().textContent, /Watchdog thresholds/);
  f.button('Reopen hive…').click();
  assert.equal(f.forms.get('settings'), null);
  assert.equal(f.forms.get('retire:c').mode, 'reopen');
  f.cell.snapshot = { brief: 'Captured brief', sessions: {} };
  f.open();
  assert.equal(f.key('settings-tab-hive'), undefined);
  assert.match(f.dialog().textContent, /Maximum active work items/);
});

test('snapshot queen popover remains read only', t => {
  const f = fixture(t, { snapshot: { sessions: { q: { label: 'Captured queen', status: 'working' } }, queenSessionId: 'q' } });
  openQueenPopover(f.ctx, f.cell, null);
  const dialog = document.body.querySelector('dialog');
  assert.match(dialog.textContent, /Captured queen, working when captured.*read only/s);
  assert.doesNotMatch(dialog.textContent, /Launch a new queen|Send brief/);
});

test('queen popover exposes launch and brief management and refreshes live status', t => {
  const f = fixture(t);
  openQueenPopover(f.ctx, f.cell, null);
  let dialog = document.body.querySelector('dialog');
  assert.match(dialog.textContent, /Setup incomplete: no queen.*Launch a new queen/s);
  f.ctx.graph.sessions = [{ sessionId: 'q', status: 'working', name: 'Queen session' }];
  f.cell.queenSessionId = 'q';
  refreshCellPopover(f.ctx);
  assert.match(dialog.textContent, /Send brief/);
  walk(dialog).find(el => el.tagName === 'button' && el.textContent === 'Send brief').click();
  assert.equal(f.sent[0].msg.type, 'hive-queen-brief');
  f.ctx.ui.cellId = () => null;
  refreshCellPopover(f.ctx);
  assert.equal(dialog.isConnected, false);
});

test('queen Inspect closes its popover before opening the session', t => {
  const f = fixture(t, { queenSessionId: 'q' });
  f.ctx.graph.sessions = [{ sessionId: 'q', status: 'working', name: 'Queen session' }];
  let inspected;
  f.ctx.ui.inspect = id => { inspected = id; };
  openQueenPopover(f.ctx, f.cell, null);
  const dialog = document.body.querySelector('dialog');
  walk(dialog).find(el => el.tagName === 'button' && el.textContent === 'Inspect').click();
  assert.equal(inspected, 'q');
  assert.equal(dialog.isConnected, false);
});

test('bee saves prevent closing settings until complete', t => {
  const f = fixture(t); f.open(null);
  let saving = true;
  f.ctx.bees.saving = () => saving;
  press(f.dialog(), 'Escape'); f.draw(null);
  assert.ok(f.dialog());
  saving = false;
  f.key('settings-close').click(); f.draw(null);
  assert.equal(f.dialog(), undefined);
});

test('title edits inline and queen pill opens its popover', () => {
  const source = readFileSync(new URL('../public/cell-view.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /infoDrawer|info:|openInfo|['"]Info['"]/);
  assert.doesNotMatch(source, /openGoalPopover/);
  assert.match(source, /cellTitle\(ctx, cell\)/);
  assert.match(source, /queenPill\(ctx, cell, event => openQueenPopover\(ctx, cell, event.currentTarget\)\)/);
});

test('goal saves prevent closing settings across tabs and closing clears the goal draft', t => {
  const f = fixture(t); f.open();
  const form = walk(f.dialog()).find(el => el.getAttribute('class') === 'hive-form hive-goal');
  fire(form, 'submit'); f.draw();
  assert.equal(f.sent[0].msg.type, 'hive-cell-goal');
  f.key('settings-tab-all').click(); f.draw();
  press(f.dialog(), 'Escape'); f.draw();
  assert.ok(f.dialog());
  f.sent[0].options.onReply({ ok: true, updatedAt: 'v2' }); f.draw();
  f.key('settings-close').click(); f.draw();
  assert.equal(f.dialog(), undefined);
  assert.equal(f.forms.get('goal:c'), null);
});


test('sections keep every setting reachable and Advanced collapsed across redraws', t => {
  const f = fixture(t); f.open();
  assert.ok(f.key('goal:c:goal'));
  assert.match(f.dialog().textContent, /How the queen works/);
  assert.ok(f.key('settings-rename-open:c'));
  assert.ok(f.key('goal:c:acceptance'));
  assert.doesNotMatch(f.dialog().textContent, /Watchdog thresholds|Codex approvals|Turn hive off/);
  const section = name => { f.key(`settings-section-hive-${name}`).click(); f.draw(); };
  section('agents');
  assert.match(f.dialog().textContent, /Codex approvals.*Default worker.*Reviewers/s);
  assert.ok(f.key('codex-approvals:c'));
  for (const slot of ['primary', 'secondary']) for (const field of ['agent', 'model', 'effort']) assert.ok(f.key(`review-policy:c:${slot}:${field}`));
  section('lifecycle');
  assert.match(f.dialog().textContent, /Turn hive off.*Retire hive/s);
  section('advanced');
  let details = walk(f.dialog()).find(el => el.tagName === 'details');
  assert.equal(details.getAttribute('open'), null);
  assert.match(details.children[0].textContent, /Advanced/);
  details.open = true; fire(details, 'toggle'); f.draw();
  details = walk(f.dialog()).find(el => el.tagName === 'details');
  assert.equal(details.getAttribute('open'), '');
  assert.equal(walk(details).filter(el => el.getAttribute('type') === 'number').length, 15);
  f.key('watchdog:c:workerMinutes').value = '19'; fire(f.key('watchdog:c:workerMinutes'), 'input'); f.draw();
  f.button('Reset to defaults').click(); f.draw();
  assert.equal(f.key('watchdog:c:workerMinutes').value, 30);
  const form = walk(f.dialog()).find(el => el.getAttribute('class') === 'hive-form hive-watchdog');
  fire(form, 'submit');
  assert.deepEqual(Object.values(f.sent.at(-1).msg.settings), [30, 30, 60, 30, 24, 7, 30, 30, 15, 5, 30, 10, 10, 10, 30]);
  f.sent.at(-1).options.onReply({ ok: true });
  details = walk(f.dialog()).find(el => el.tagName === 'details');
  details.open = false; fire(details, 'toggle'); f.draw();
  assert.equal(walk(f.dialog()).find(el => el.tagName === 'details').getAttribute('open'), null);
  f.key('settings-tab-all').click(); f.draw();
  assert.ok(f.key('capacity-limit'));
  assert.match(f.dialog().textContent, /Pop up/);
  assert.ok(walk(f.dialog()).find(el => el.getAttribute('aria-label') === 'Number of bees'));
  assert.equal(walk(f.dialog()).find(el => el.getAttribute('aria-label') === 'Bee behaviour'), undefined);
  f.key('settings-section-all-advanced').click(); f.draw();
  assert.equal(walk(f.dialog()).find(el => el.tagName === 'details').getAttribute('open'), null);
  assert.ok(f.key('settings-bd-path'));
  assert.ok(f.key('settings-bd-recheck'));
});

test('section navigation is keyboard accessible and remembers viewer choices safely', t => {
  const previous = globalThis.localStorage;
  const values = new Map();
  globalThis.localStorage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  t.after(() => { globalThis.localStorage = previous; });
  const f = fixture(t); f.open();
  press(f.key('settings-section-hive-general'), 'ArrowRight'); f.draw();
  assert.equal(document.activeElement, f.key('settings-section-hive-agents'));
  assert.equal(f.key('settings-section-hive-agents').getAttribute('aria-selected'), 'true');
  f.key('settings-close').click(); f.draw(); f.open();
  assert.equal(f.key('settings-section-hive-agents').getAttribute('aria-selected'), 'true');
  globalThis.localStorage = { getItem() { throw Error('denied'); }, setItem() { throw Error('denied'); } };
  f.key('settings-close').click(); f.draw(); f.open();
  assert.equal(f.key('settings-section-hive-general').getAttribute('aria-selected'), 'true');
  press(f.key('settings-section-hive-general'), 'End'); f.draw();
  assert.equal(f.key('settings-section-hive-advanced').getAttribute('aria-selected'), 'true');
});


test('All hives remembers its section independently and resets the bd draft', t => {
  const previous = globalThis.localStorage;
  const values = new Map();
  globalThis.localStorage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  t.after(() => { globalThis.localStorage = previous; });
  const f = fixture(t); f.open();
  f.key('settings-section-hive-agents').click(); f.draw();
  f.key('settings-tab-all').click(); f.draw();
  f.key('settings-section-all-advanced').click(); f.draw();
  f.key('settings-bd-path').value = '/tmp/custom-bd'; fire(f.key('settings-bd-path'), 'input'); f.draw();
  f.button('Reset to defaults').click(); f.draw();
  assert.equal(f.key('settings-bd-path').value, '');
  assert.deepEqual(f.writes, []);
  f.key('settings-close').click(); f.draw(); f.open(null);
  assert.equal(f.key('settings-section-all-advanced').getAttribute('aria-selected'), 'true');
  assert.equal(document.activeElement, f.key('settings-close'));
  f.key('settings-close').click(); f.draw(); f.open();
  assert.equal(f.key('settings-section-hive-agents').getAttribute('aria-selected'), 'true');
  f.key('settings-close').click(); f.draw();
  values.set('hive:settings-section:hive', 'unknown'); f.open();
  assert.equal(f.key('settings-section-hive-general').getAttribute('aria-selected'), 'true');
});


test('name editing stays in the modal and prevents closing while its save is pending', t => {
  const f = fixture(t); f.open();
  f.key('settings-rename-open:c').click(); f.draw();
  assert.equal(document.activeElement, f.key('settings-rename:c'));
  assert.equal(f.forms.get('rename:c'), undefined);
  const form = walk(f.dialog()).find(el => el.getAttribute('class') === 'hive-title-edit');
  fire(form, 'submit'); f.draw();
  assert.equal(f.sent[0].msg.type, 'hive-cell-rename');
  f.key('settings-section-hive-agents').click(); f.draw();
  f.key('settings-close').click(); f.draw();
  assert.ok(f.dialog());
  f.sent[0].options.onReply({ ok: true }); f.draw();
  f.key('settings-close').click(); f.draw();
  assert.equal(f.dialog(), undefined);
});

test('section selection and resets redraw immediately through the UI state API', t => {
  const f = fixture(t); f.open();
  const setForm = f.ctx.ui.setForm;
  f.ctx.ui.setForm = (key, value) => { setForm(key, value); f.draw(); };
  f.key('settings-section-hive-advanced').click();
  assert.ok(f.key('watchdog:c:workerMinutes'));
  f.key('watchdog:c:workerMinutes').value = '19'; fire(f.key('watchdog:c:workerMinutes'), 'input');
  f.button('Reset to defaults').click();
  assert.equal(f.key('watchdog:c:workerMinutes').value, 30);
  f.key('settings-tab-all').click();
  f.key('settings-section-all-advanced').click();
  f.key('settings-bd-path').value = '/tmp/bd'; fire(f.key('settings-bd-path'), 'input');
  f.button('Reset to defaults').click();
  assert.equal(f.key('settings-bd-path').value, '');
});

for (const section of ['agents', 'advanced']) test(`retired hive explains its remembered ${section} section`, t => {
  const previous = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => section };
  t.after(() => { globalThis.localStorage = previous; });
  const f = fixture(t, { enabled: false, retired: { outcome: 'done', summary: 'Shipped' } });
  f.open();
  assert.equal(f.key(`settings-section-hive-${section}`).getAttribute('aria-selected'), 'true');
  assert.match(f.dialog().textContent, /Reopen the hive in Lifecycle to change these settings/);
});

test('All hives settings toggle keep-awake and its AC-only sub-option and show whether it is held', async t => {
  const f = fixture(t);
  f.ctx.hive.keepAwake = { holding: true, pid: 4321, detail: 'Keeping the Mac awake while Hive work is active.' };
  f.open(null);
  assert.match(f.dialog().textContent, /Keep Mac awake while Hive work is active.*Only on AC power/s);
  assert.notEqual(f.key('settings-keep-awake').getAttribute('checked'), null);
  assert.notEqual(f.key('settings-keep-awake-ac').getAttribute('checked'), null);
  assert.match(f.dialog().textContent, /Now: keeping the Mac awake \(caffeinate pid 4321\)/);
  f.key('settings-keep-awake').checked = false;
  fire(f.key('settings-keep-awake'), 'change');
  await new Promise(resolve => setImmediate(resolve)); f.draw(null);
  assert.deepEqual(f.writes, [['keepAwake', false]]);
  assert.match(f.dialog().textContent, /Keep-awake preference saved/);
  assert.notEqual(f.key('settings-keep-awake-ac').getAttribute('disabled'), null);
  f.ctx.hive.keepAwake = { holding: false, detail: 'Off in Hive settings.' };
  f.draw(null);
  assert.match(f.dialog().textContent, /Now: not keeping the Mac awake\. Off in Hive settings\./);
  f.ctx.api.settings().keepAwake = true;
  f.ctx.api.settings.set = async (key, value) => { f.writes.push([key, value]); f.ctx.api.settings()[key] = value; };
  f.draw(null);
  f.key('settings-keep-awake-ac').checked = false;
  fire(f.key('settings-keep-awake-ac'), 'change');
  await new Promise(resolve => setImmediate(resolve)); f.draw(null);
  assert.deepEqual(f.writes.at(-1), ['keepAwakeAcOnly', false]);
});

test('All hives settings offer sub-cluster patterns, off by default', async t => {
  const f = fixture(t);
  f.open(null);
  assert.match(f.dialog().textContent, /Patterns on sub-clusters/);
  assert.equal(f.key('settings-sub-patterns').getAttribute('checked'), null);
  f.key('settings-sub-patterns').checked = true;
  fire(f.key('settings-sub-patterns'), 'change');
  await new Promise(resolve => setImmediate(resolve)); f.draw(null);
  assert.deepEqual(f.writes, [['subClusterPatterns', true]]);
  assert.notEqual(f.key('settings-sub-patterns').getAttribute('checked'), null);
  assert.match(f.dialog().textContent, /Pattern preference saved/);
});

test('the approved queen models list saves a normalised list and resets to the default', async t => {
  const f = fixture(t); f.open(null);
  const input = () => f.key('settings-queen-models');
  const submit = () => fire(walk(f.dialog()).find(el => el.getAttribute('id') === 'hive-queen-models-setting'), 'submit');
  assert.equal(input().value, 'opus, sol');
  input().value = ' Sonnet,\nopus , sonnet,, '; fire(input(), 'input');
  submit(); await new Promise(resolve => setImmediate(resolve)); f.draw(null);
  assert.deepEqual(f.writes, [['queenModels', 'sonnet, opus']]);
  assert.equal(input().value, 'sonnet, opus');
  assert.match(f.dialog().textContent, /Approved queen models saved/);
  f.key('settings-queen-models-reset').click(); f.draw(null);
  assert.equal(input().value, 'opus, sol');
  submit(); await new Promise(resolve => setImmediate(resolve)); f.draw(null);
  assert.deepEqual(f.writes.at(-1), ['queenModels', 'opus, sol']);
  f.ctx.api.settings.set = async () => { throw new Error('disk full'); };
  submit(); await new Promise(resolve => setImmediate(resolve)); f.draw(null);
  assert.match(f.dialog().textContent, /Could not save approved queen models: disk full/);
});
