import { h } from './dom.js';
import { HIVE_VIEW } from './deep-links.js';
import { confirmHive } from './confirm-dialog.js';

export const STORE_NOTICE_ID = 'hive-store';

const STATES = {
  'migration-required': {
    title: 'Hive\'s store needs a one-way upgrade',
    body: b => `bd ${b.version} can't open Hive's store until it is upgraded. Until then Hive can't change cells, reviews or requests.`,
  },
  'missing-binary': {
    title: 'Hive can\'t find bd',
    body: () => 'Beads (bd) is not available, so Hive can\'t read or write its store.',
  },
  incompatible: {
    title: 'This bd can\'t open Hive\'s store',
    body: b => (b.version ? `bd ${b.version} isn't supported with this store, so Hive can't read or write it.` : 'Hive can\'t read or write its store with this bd.'),
  },
  damaged: {
    title: 'Hive\'s store location is occupied',
    body: () => 'Something Hive didn\'t create is where its store should be, so Hive won\'t use it.',
  },
};

const MAX_DELAY = 2 ** 31 - 1;

export function storeAttention(hive, now = Date.now()) {
  const b = hive?.backend;
  if (!b || hive.metadataError || !STATES[b.state]) return null;
  const since = Number(b.since) || 0;
  const episode = JSON.stringify([b.state, since, b.version || null, b.migration?.from ?? null, b.migration?.to ?? null]);
  const due = Number(b.attentionAt) > since ? Number(b.attentionAt) : 0;
  return { state: b.state, episode, due, ready: due <= now, ...STATES[b.state], text: STATES[b.state].body(b) };
}

export const storeNeedsHuman = (hive, now = Date.now()) => Boolean(storeAttention(hive, now)?.ready);

// One board card while the store needs the human, raised once per state
// change and taken down when the store is ready again. Core offers extensions
// no Needs you item, so this persistent card is the board-wide prompt.
export function createStoreNotifications(api, { read = () => [], write = () => {}, open = href => { globalThis.location.hash = href; }, now = () => Date.now(), schedule = (fn, ms) => setTimeout(fn, ms), cancel = id => clearTimeout(id), onDue = () => {} } = {}) {
  const seen = new Set(read() || []);
  let shown = null;
  let timer = null;
  const withdraw = () => {
    if (!shown) return;
    api.ui?.withdraw?.(STORE_NOTICE_ID);
    shown = null;
  };
  const run = hive => {
    if (timer !== null) { cancel(timer); timer = null; }
    if (!hive?.backend) return;
    const t = now();
    const att = storeAttention(hive, t);
    if (!att) {
      if (hive.backend.state === 'ready') withdraw();
      return;
    }
    if (!att.ready) {
      if (shown && shown.episode !== att.episode) withdraw();
      timer = schedule(() => { timer = null; run(hive); onDue(); }, Math.min(MAX_DELAY, Math.max(0, att.due - t)));
      return;
    }
    if (shown?.episode === att.episode || seen.has(att.episode) || !api.ui?.notify) return;
    const token = { episode: att.episode };
    shown = token;
    try {
      Promise.resolve(api.ui.notify({ id: STORE_NOTICE_ID, title: att.title, body: att.text, actions: [{ id: 'open', label: 'Open Hive', primary: true }] })).then(action => {
        if (shown !== token) return;
        shown = null;
        // Board cards do not survive a reload, so only an answered card
        // keeps this state from being raised again.
        seen.add(token.episode);
        write([...seen].slice(-50));
        if (action === 'open') open(HIVE_VIEW);
      }).catch(() => {});
    } catch {}
  };
  run.dispose = () => { if (timer !== null) { cancel(timer); timer = null; } };
  return run;
}

function upgradeButton(ctx, b) {
  const { send, busy } = ctx;
  return h('button', {
    type: 'button',
    class: 'hive-btn hive-btn-primary',
    'data-autofocus': '',
    'data-focus-key': 'store-modal-primary',
    disabled: busy('hive-setup-upgrade'),
    onclick: async () => {
      const ok = await confirmHive(`Hive will copy its store to a backup folder beside it, then run bd migrate schema. After the upgrade, bd releases older than ${b.version} cannot open the store; the backup is the way back.`, { title: 'Upgrade Hive\'s store?', accept: 'Back up and upgrade' });
      if (ok) send({ type: 'hive-setup-upgrade' });
    },
  }, busy('hive-setup-upgrade') ? 'Upgrading…' : 'Back up and upgrade store');
}

function recheckButton(ctx) {
  const { send, busy } = ctx;
  return h('button', {
    type: 'button',
    class: 'hive-btn hive-btn-primary',
    'data-autofocus': '',
    'data-focus-key': 'store-modal-primary',
    disabled: busy('hive-setup-recheck'),
    onclick: () => send({ type: 'hive-setup-recheck' }),
  }, busy('hive-setup-recheck') ? 'Checking…' : 'Recheck now');
}

function explanation(b) {
  if (b.state === 'migration-required' && b.migration) {
    return [
      h('p', {}, `The installed bd (${b.version}) won't read or write a store at schema v${b.migration.from} until it is upgraded to v${b.migration.to}.`),
      h('p', {}, 'Back up and upgrade copies the store to a dated backup folder beside it, then runs bd\'s own upgrade. The upgrade is one-way: older bd releases can\'t open the store afterwards, and the backup is the way back.'),
      h('p', { class: 'hive-muted' }, 'To keep the store as it is instead, reinstall a bd release that matches it. Hive notices within a minute.'),
    ];
  }
  if (b.state === 'missing-binary') {
    return [
      h('p', {}, b.detail || ''),
      h('p', {}, 'Install Beads, for example with ', h('code', {}, 'brew install beads'), '. Hive notices within a minute; Recheck now checks straight away. If bd is installed somewhere the server can\'t see, set its absolute path in Hive → Settings.'),
    ];
  }
  return [
    h('p', {}, b.detail || ''),
    h('p', { class: 'hive-muted' }, 'Hive checks bd again by itself and notices within a minute once this is fixed.'),
  ];
}

export function storeModal(ctx, { dismiss }) {
  const b = ctx.hive.backend;
  const att = storeAttention(ctx.hive);
  if (!att?.ready) return null;
  const primary = b.state === 'migration-required' && b.migration ? upgradeButton(ctx, b) : recheckButton(ctx);
  const later = h('button', { type: 'button', class: 'hive-btn', 'data-focus-key': 'store-modal-later', onclick: dismiss }, 'Not now');
  const dialog = h('div', {
    class: 'hive-dialog hive-store-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'hive-store-title',
    onkeydown: e => {
      if (e.key === 'Escape') { e.preventDefault(); dismiss(); return; }
      if (e.key !== 'Tab') return;
      const items = [later, primary].filter(el => !el.disabled);
      if (!items.length) return;
      e.preventDefault();
      const i = items.indexOf(document.activeElement);
      items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
    },
  },
  h('header', { class: 'hive-dialog-head' }, h('h2', { id: 'hive-store-title' }, att.title)),
  h('div', { class: 'hive-dialog-body' }, ...explanation(b)),
  h('footer', { class: 'hive-dialog-foot' }, later, primary));
  return h('div', { class: 'hive-modal hive-store-modal', dataset: { episode: att.episode } }, dialog);
}
