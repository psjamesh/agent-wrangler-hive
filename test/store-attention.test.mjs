import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, byTag, press } from './helpers/dom.mjs';
import { storeAttention, storeNeedsHuman, createStoreNotifications, storeModal, STORE_NOTICE_ID } from '../public/store-attention.js';
import { MISSING_GRACE_MS, attentionAt } from '../server/beads.js';
import { HIVE_VIEW } from '../public/deep-links.js';

const T0 = 1_000_000_000;
const migration = (over = {}) => ({ backend: { state: 'migration-required', version: '1.4.0', since: T0, detail: 'needs upgrade', migration: { from: 66, to: 74, command: 'bd migrate schema' }, ...over } });
const backend = (state, over = {}) => {
  const b = { state, version: '1.3.4', since: T0, detail: `${state} detail`, ...over };
  return { backend: { ...b, attentionAt: attentionAt(b) } };
};

test('only states the human must act on need attention', () => {
  for (const state of ['ready', 'unknown', 'uninitialized', 'error']) assert.equal(storeAttention(backend(state), T0), null, state);
  for (const state of ['migration-required', 'incompatible', 'damaged']) assert.equal(storeAttention(backend(state), T0).ready, true, state);
  assert.equal(storeAttention({ ...migration(), metadataError: 'broken' }, T0), null);
});

test('a missing bd is raised only once it has stayed missing past the grace period', () => {
  const hive = backend('missing-binary');
  assert.equal(storeNeedsHuman(hive, T0 + MISSING_GRACE_MS - 1), false);
  assert.equal(storeNeedsHuman(hive, T0 + MISSING_GRACE_MS), true);
});

test('the episode changes with the state and its entry time, not with each recheck', () => {
  const a = storeAttention(migration(), T0).episode;
  assert.equal(storeAttention(migration({ checkedAt: T0 + 60000, detail: 'other' }), T0).episode, a);
  assert.notEqual(storeAttention(migration({ since: T0 + 5 }), T0).episode, a);
  assert.notEqual(storeAttention(migration({ version: '1.5.0' }), T0).episode, a);
});

function notifier({ seen = [], clock = T0 } = {}) {
  const calls = [];
  const withdrawn = [];
  const opened = [];
  const timers = [];
  let stored = seen;
  const resolvers = [];
  const api = { ui: {
    notify(card) { calls.push(card); return new Promise((resolve) => { resolvers.push(resolve); }); },
    withdraw(id) { withdrawn.push(id); },
  } };
  const t = { now: clock };
  const run = createStoreNotifications(api, {
    read: () => stored, write: (v) => { stored = v; }, open: (href) => opened.push(href), now: () => t.now,
    schedule: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, cancel() {},
  });
  return { run, calls, withdrawn, opened, timers, t, stored: () => stored, answer: (v) => resolvers.at(-1)(v), resolvers };
}

test('the card is raised on first sight of a store needing action, even on a fresh board load', () => {
  const n = notifier();
  n.run(migration());
  assert.equal(n.calls.length, 1);
  assert.equal(n.calls[0].id, STORE_NOTICE_ID);
  assert.match(n.calls[0].title, /one-way upgrade/);
  assert.deepEqual(n.calls[0].actions.map((a) => a.label), ['Open Hive']);
});

test('the card is raised once per state change and updated in place for a new one', () => {
  const n = notifier();
  n.run(migration());
  n.run(migration({ checkedAt: T0 + 60000 }));
  assert.equal(n.calls.length, 1);
  n.run(backend('incompatible', { since: T0 + 1000 }));
  assert.equal(n.calls.length, 2);
  assert.equal(n.calls[1].id, STORE_NOTICE_ID);
  assert.deepEqual(n.withdrawn, []);
});

test('the card is withdrawn when the store is ready again, and not while a recheck is running', () => {
  const n = notifier();
  n.run(migration());
  n.run(backend('unknown'));
  assert.deepEqual(n.withdrawn, []);
  n.run(backend('ready'));
  assert.deepEqual(n.withdrawn, [STORE_NOTICE_ID]);
  n.run(migration({ since: T0 + 90000 }));
  assert.equal(n.calls.length, 2, 'a later return to the same state is a new state change');
});

test('a card the human closed is not raised again for the same state, even after a reload', async () => {
  const n = notifier();
  n.run(migration());
  n.answer(null);
  await new Promise(setImmediate);
  n.run(migration());
  assert.equal(n.calls.length, 1);
  const reloaded = notifier({ seen: n.stored() });
  reloaded.run(migration());
  assert.equal(reloaded.calls.length, 0);
});

test('a card left unanswered is raised again after a reload, since board cards do not survive one', () => {
  const n = notifier();
  n.run(migration());
  assert.deepEqual(n.stored(), []);
  const reloaded = notifier({ seen: n.stored() });
  reloaded.run(migration());
  assert.equal(reloaded.calls.length, 1);
});

test('a card replaced by a newer state does not mark the newer state as answered', async () => {
  const n = notifier();
  n.run(migration());
  n.run(backend('incompatible', { since: T0 - 1 }));
  n.resolvers[0](null);
  await new Promise(setImmediate);
  assert.equal(n.stored().length, 0);
});

test('Open Hive opens the Hive view', async () => {
  const n = notifier();
  n.run(migration());
  n.answer('open');
  await new Promise(setImmediate);
  assert.deepEqual(n.opened, [HIVE_VIEW]);
});

test('a missing bd waits out the grace period before raising the card', () => {
  const n = notifier();
  n.run(backend('missing-binary'));
  assert.equal(n.calls.length, 0);
  assert.equal(n.timers.at(-1).ms, MISSING_GRACE_MS);
  n.t.now = T0 + MISSING_GRACE_MS;
  n.timers.at(-1).fn();
  assert.equal(n.calls.length, 1);
  assert.match(n.calls[0].title, /can't find bd/);
});

test('a reinstall that briefly loses bd raises nothing', () => {
  const n = notifier();
  n.run(backend('ready'));
  n.run(backend('missing-binary', { since: T0 }));
  n.t.now = T0 + 20000;
  n.run(backend('ready', { since: T0 + 20000 }));
  assert.equal(n.calls.length, 0);
});

function modal(t, hive, { busy = () => false } = {}) {
  installDom(t);
  const sent = [];
  let dismissed = 0;
  const el = storeModal({ hive, send: (f) => sent.push(f), busy }, { dismiss: () => { dismissed += 1; } });
  if (el) document.body.append(el);
  return { el, sent, dismissed: () => dismissed };
}

test('the migration modal explains the upgrade and offers it through the confirmation dialog', async (t) => {
  const { el, sent } = modal(t, migration());
  assert.match(el.textContent, /one-way upgrade/);
  assert.match(el.textContent, /schema v66 until it is upgraded to v74/);
  const buttons = byTag(el, 'button');
  assert.deepEqual(buttons.map((b) => b.textContent), ['Not now', 'Back up and upgrade store']);
  assert.equal(buttons[1].getAttribute('data-autofocus'), '');
  buttons[1].click();
  await new Promise(setImmediate);
  const confirm = document.body.querySelector('dialog');
  assert.ok(confirm, 'the existing upgrade confirmation opens');
  const accept = byTag(confirm, 'button').find((b) => b.textContent === 'Back up and upgrade');
  accept.click();
  await new Promise(setImmediate);
  assert.deepEqual(sent, [{ type: 'hive-setup-upgrade' }]);
});

test('cancelling the confirmation sends nothing', async (t) => {
  const { el, sent } = modal(t, migration());
  byTag(el, 'button')[1].click();
  await new Promise(setImmediate);
  byTag(document.body.querySelector('dialog'), 'button').find((b) => b.textContent === 'Cancel').click();
  await new Promise(setImmediate);
  assert.deepEqual(sent, []);
});

test('the modal is dismissed by Not now and by Escape', (t) => {
  const { el, dismissed } = modal(t, migration());
  byTag(el, 'button')[0].click();
  press(el.firstChild, 'Escape');
  assert.equal(dismissed(), 2);
});

test('the modal shows the upgrade in progress', (t) => {
  const { el } = modal(t, migration(), { busy: (type) => type === 'hive-setup-upgrade' });
  const primary = byTag(el, 'button')[1];
  assert.equal(primary.textContent, 'Upgrading…');
  assert.equal(primary.getAttribute('disabled'), '');
});

test('the missing-bd and incompatible modals offer Recheck', (t) => {
  const missing = modal(t, backend('missing-binary', { since: Date.now() - MISSING_GRACE_MS }));
  assert.match(missing.el.textContent, /brew install beads/);
  const recheck = byTag(missing.el, 'button')[1];
  assert.equal(recheck.textContent, 'Recheck now');
  recheck.click();
  assert.deepEqual(missing.sent, [{ type: 'hive-setup-recheck' }]);
  const bad = modal(t, backend('incompatible'));
  assert.match(bad.el.textContent, /incompatible detail/);
  assert.equal(byTag(bad.el, 'button')[1].textContent, 'Recheck now');
});

test('no modal while the store is ready, uninitialized or a missing bd is still in its grace period', (t) => {
  assert.equal(modal(t, backend('ready')).el, null);
  assert.equal(modal(t, backend('uninitialized')).el, null);
  assert.equal(modal(t, backend('missing-binary', { since: Date.now() })).el, null);
});
