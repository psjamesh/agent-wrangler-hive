import { settingsModal, settingsButton } from './settings-view.js';
import { h } from './dom.js';
import { noticesEl } from './widgets.js';
import { confirmHive } from './confirm-dialog.js';

const STATE_TEXT = {
  unknown: 'Checking for Beads…',
  'missing-binary': 'Beads (bd) is not available to the server.',
  incompatible: 'This Beads version or store is not supported.',
  uninitialized: 'Beads is installed. Hive\'s private store has not been created yet.',
  damaged: 'Hive\'s store location is occupied by something Hive did not create.',
  error: 'The Beads store could not be opened.',
  'migration-required': 'This bd version needs a one-way upgrade of Hive\'s store first.',
  ready: 'Ready.',
};

export function setupNeeded(hive) {
  return Boolean(hive.metadataError) || hive.backend.state !== 'ready';
}

export function renderSetup(ctx) {
  const { hive, send, busy } = ctx;
  const b = hive.backend;
  const rows = [
    ['Status', STATE_TEXT[b.state] || b.state],
    ['Detail', b.detail || ''],
    ['bd', b.executable ? `${b.executable}${b.version ? ` (${b.version})` : ''}` : 'not found'],
    ['Supported', `bd ${b.supported} tested; newer 1.x with a warning; embedded Dolt`],
    ['Store', b.workspaceDir],
  ];
  const actions = [
    h('button', { type: 'button', class: 'hive-btn', disabled: busy('hive-setup-recheck'), onclick: () => send({ type: 'hive-setup-recheck' }) }, busy('hive-setup-recheck') ? 'Checking…' : 'Recheck'),
  ];
  if (b.state === 'migration-required' && b.migration && !hive.metadataError) {
    actions.push(h('button', {
      type: 'button',
      class: 'hive-btn hive-btn-primary',
      disabled: busy('hive-setup-upgrade'),
      onclick: async () => {
        const ok = await confirmHive(`Hive will copy its store to a backup folder beside it, then run bd migrate schema. After the upgrade, bd releases older than ${b.version} cannot open the store; the backup is the way back.`, { title: 'Upgrade Hive\'s store?', accept: 'Back up and upgrade' });
        if (ok) send({ type: 'hive-setup-upgrade' });
      },
    }, busy('hive-setup-upgrade') ? 'Upgrading…' : 'Back up and upgrade store'));
  }
  if (b.state === 'uninitialized' && !hive.metadataError) {
    actions.push(h('button', {
      type: 'button',
      class: 'hive-btn hive-btn-primary',
      disabled: busy('hive-setup-init'),
      onclick: () => send({ type: 'hive-setup-init' }),
    }, busy('hive-setup-init') ? 'Creating…' : 'Create Hive store'));
  }
  return h('section', { class: 'hive-setup', 'aria-labelledby': 'hive-setup-title' },
    h('div', { class: 'hive-overhead' }, h('h2', { id: 'hive-setup-title' }, 'Set up Hive'), settingsButton(ctx), settingsModal(ctx)),
    hive.metadataError ? h('p', { class: 'hive-error', role: 'alert' }, hive.metadataError) : null,
    h('dl', { class: 'hive-setup-facts' }, rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
    b.state === 'uninitialized'
      ? h('p', {}, 'Creating the store runs bd init in the folder above, outside any source repository, with agent-instruction files and git hooks turned off. bd makes that folder a private git repository of its own. No product repository is touched.')
      : null,
    b.state === 'missing-binary'
      ? h('div', { class: 'hive-help' },
        h('p', {}, 'Install Beads; Hive notices within a minute, or press Recheck. With Homebrew: '), h('code', {}, 'brew install beads'),
        h('p', {}, 'Other platforms: follow the Beads installation guide. If bd is installed somewhere the server cannot see, set its absolute path in Hive → Settings.'))
      : null,
    b.state === 'migration-required' && b.migration
      ? h('div', { class: 'hive-help' },
        h('p', {}, `bd ${b.version} will not read or write a store at schema v${b.migration.from} until it is upgraded to v${b.migration.to}. The upgrade is one-way: older bd releases cannot open the store afterwards.`),
        h('p', {}, 'Back up and upgrade copies the store to a dated backup folder beside it, then runs bd\'s own upgrade. To go back later, put the backup in place and reinstall the older bd. To keep the store as it is, install a bd release that matches it; Hive notices within a minute.'),
        h('p', {}, 'The same upgrade by hand:'), h('code', {}, b.migration.command))
      : null,
    h('div', { class: 'hive-actions' }, actions),
    noticesEl(ctx),
    h('p', { class: 'hive-muted' }, 'Until the store is ready, Hive tools refuse to make changes. Existing Hive metadata is kept.'));
}
