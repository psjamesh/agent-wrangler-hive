import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { behave, hardenedAdapter } from './helpers/beads-fake.mjs';
import { createBeadsAdapter, parseVersion, versionSupport, versionSupported, SUPPORTED_BD } from '../server/beads.js';

const v = (text) => parseVersion(`bd version ${text} (Homebrew)`);

test('versions in the tested range are tested', () => {
  for (const text of ['1.3.4', '1.3.9', '1.4.0', '1.4.12']) assert.equal(versionSupport(v(text)), 'tested', text);
});

test('newer 1.x minor versions are accepted as untested', () => {
  for (const text of ['1.5.0', '1.9.3', '1.42.0']) {
    assert.equal(versionSupport(v(text)), 'untested', text);
    assert.equal(versionSupported(v(text)), true, text);
  }
});

test('older versions, 2.x and 0.x are unsupported', () => {
  for (const text of ['1.3.3', '1.2.9', '1.0.0', '0.9.9', '2.0.0', '2.4.1', '3.0.0']) {
    assert.equal(versionSupport(v(text)), 'unsupported', text);
    assert.equal(versionSupported(v(text)), false, text);
  }
  assert.equal(versionSupport(null), 'unsupported');
});

test('the tested label matches the tested range', () => {
  assert.equal(SUPPORTED_BD.label, `>=${SUPPORTED_BD.major}.${SUPPORTED_BD.minMinor}.${SUPPORTED_BD.minPatch} <${SUPPORTED_BD.major}.${SUPPORTED_BD.testedMinor + 1}.0`);
});

function adapter(t, { version, schema = 1, info = null }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-bd-version-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const exe = path.join(root, 'bd');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const workspaceDir = path.join(root, 'store');
  fs.mkdirSync(path.join(workspaceDir, '.beads'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.beads', 'metadata.json'), JSON.stringify({ backend: 'dolt', dolt_mode: 'embedded' }));
  const calls = [];
  return {
    calls,
    beads: createBeadsAdapter({
      workspaceDir, homeDir: path.join(root, 'home'), scratchDir: path.join(root, 'scratch'), configuredPath: () => exe, log() {},
      execFile(file, argv, options, callback) {
        const args = argv.filter((a) => a !== '--readonly');
        calls.push(args);
        if (args[0] === 'info' && info) {
          setImmediate(() => callback(Object.assign(new Error('exit 1'), { code: 1 }), '', info));
          return { stdin: { end() {} }, on() {} };
        }
        const out = args[0] === '--version' ? `bd version ${version}` : args[0] === 'schema' ? JSON.stringify({ schema_version: schema }) : '{}';
        setImmediate(() => callback(null, out, ''));
        return { stdin: { end() {} }, on() {} };
      },
    }),
  };
}

test('a tested bd is ready without a warning', async (t) => {
  const { beads } = adapter(t, { version: '1.4.0' });
  const state = await beads.probe();
  assert.equal(state.state, 'ready');
  assert.equal(state.warning, undefined);
});

test('a newer 1.x bd is ready with an untested-version warning', async (t) => {
  const { beads } = adapter(t, { version: '1.5.2' });
  const state = await beads.probe();
  assert.equal(state.state, 'ready');
  assert.match(state.warning, /^Untested bd version 1\.5\.2\./);
  assert.match(state.warning, />=1\.3\.4 <1\.5\.0/);
});

test('bd 2.x is refused before Hive touches the store', async (t) => {
  const { beads, calls } = adapter(t, { version: '2.0.0' });
  const state = await beads.probe();
  assert.equal(state.state, 'incompatible');
  assert.match(state.detail, /bd 2\.0\.0 is not supported/);
  assert.deepEqual(calls.map((a) => a[0]), ['--version']);
});

test('a bd older than the minimum is refused', async (t) => {
  const { beads } = adapter(t, { version: '1.3.3' });
  assert.equal((await beads.probe()).state, 'incompatible');
});

test('a JSON schema mismatch is refused even for a tested or newer bd', async (t) => {
  for (const version of ['1.4.0', '1.6.0']) {
    const { beads, calls } = adapter(t, { version, schema: 2 });
    const state = await beads.probe();
    assert.equal(state.state, 'incompatible', version);
    assert.match(state.detail, /JSON schema 2; Hive supports schema 1/);
    assert.ok(!calls.some((a) => a[0] === 'info'), 'the store is not opened');
  }
});

const consentRefusal = JSON.stringify({
  error: 'database schema is at v66; this bd requires v74 (8 pending migration(s)), and bd no longer migrates a database without explicit consent',
  migrate_consent: { current_version: 66, required_version: 74, human_decision_required: true, options: [{ id: 'migrate', commands: ['bd migrate schema'] }] },
  schema_version: 1,
}, null, 2);

const skewRefusal = JSON.stringify({
  error: 'schema version mismatch: database is at v74, binary knows up to v66 (8 migrations ahead)',
  schema_skew: { current_version: 74, delta: 8, required_version: 66 },
  schema_version: 1,
}, null, 2);

test('a store that needs a one-way migration is reported, not migrated', async (t) => {
  const { beads, calls } = adapter(t, { version: '1.4.0', info: consentRefusal });
  const state = await beads.probe();
  assert.equal(state.state, 'migration-required');
  assert.deepEqual({ from: state.migration.from, to: state.migration.to }, { from: 66, to: 74 });
  assert.match(state.migration.command, /^BEADS_DIR=.*\.beads .*bd migrate schema$/);
  assert.match(state.detail, /one-way/);
  assert.ok(!calls.some((a) => a[0] === 'migrate'), 'Hive never runs the migration');
});

test('the plain-text refusals bd prints under --readonly are recognised too', async (t) => {
  const behind = 'Error: failed to open database: schema version mismatch: database is at v66, binary expects v74; bd does not migrate a database without explicit consent — run `bd migrate schema` in that workspace to migrate';
  let state = await adapter(t, { version: '1.4.0', info: behind }).beads.probe();
  assert.equal(state.state, 'migration-required');
  assert.deepEqual([state.migration.from, state.migration.to], [66, 74]);
  const ahead = 'schema version mismatch: database is at v74, binary knows up to v66 (8 migrations ahead)\n  Your bd binary is stale.';
  state = await adapter(t, { version: '1.3.4', info: ahead }).beads.probe();
  assert.equal(state.state, 'incompatible');
  assert.match(state.detail, /upgraded by a newer bd \(store schema v74; bd 1\.3\.4 knows up to v66\)/);
});

test('an older bd on a store a newer bd upgraded is refused with an explanation', async (t) => {
  const { beads } = adapter(t, { version: '1.3.4', info: skewRefusal });
  const state = await beads.probe();
  assert.equal(state.state, 'incompatible');
  assert.match(state.detail, /upgraded by a newer bd/);
});

test('other open failures stay generic errors', async (t) => {
  const { beads } = adapter(t, { version: '1.4.0', info: 'Error: disk on fire' });
  const state = await beads.probe();
  assert.equal(state.state, 'error');
  assert.match(state.detail, /disk on fire/);
});

async function updateArgv(t, version, patch) {
  const f = await hardenedAdapter(t, { version, script: () => behave.ok('[{"id":"hive-a"}]') });
  await f.adapter.update('hive-a', patch, 'aw:a');
  return f.spawned.at(-1).args;
}

const after = (argv, flag) => argv.slice(argv.indexOf(flag));

test('bd 1.3 replaces and clears a summary with --notes', async (t) => {
  assert.deepEqual(after(await updateArgv(t, '1.3.4', { summary: 'New' }), '--notes'), ['--notes', 'New']);
  assert.deepEqual(after(await updateArgv(t, '1.3.4', { summary: '' }), '--notes'), ['--notes', '']);
});

test('bd 1.4 and newer replace a summary with --notes --force and clear it with --clear-notes', async (t) => {
  for (const version of ['1.4.0', '1.7.1']) {
    const replace = await updateArgv(t, version, { summary: 'New' });
    assert.deepEqual(after(replace, '--notes'), ['--notes', 'New', '--force'], version);
    const clear = await updateArgv(t, version, { summary: '' });
    assert.ok(clear.includes('--clear-notes'), version);
    assert.ok(!clear.includes('--notes') && !clear.includes('--force'), version);
  }
});

test('--force for notes never rides along with a closing status', async (t) => {
  const f = await hardenedAdapter(t, { version: '1.4.0', script: () => behave.ok('[{"id":"hive-a"}]') });
  await assert.rejects(() => f.adapter.update('hive-a', { summary: 'New', status: 'closed' }, 'aw:a'), /cannot be combined with closing/);
  assert.equal(f.spawned.length, 0);
  await f.adapter.update('hive-a', { summary: 'New', status: 'in_progress' }, 'aw:a');
  assert.ok(!f.spawned.at(-1).args.includes('--assignee'));
});

function upgradable(t, { swapDuringCopy = false, linkedData = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-bd-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const exe = path.join(root, 'bd');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const workspaceDir = path.join(root, 'beads');
  if (linkedData) {
    fs.mkdirSync(path.join(root, 'elsewhere'), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.beads'), { recursive: true });
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(workspaceDir, '.beads', 'embeddeddolt'));
  } else {
    fs.mkdirSync(path.join(workspaceDir, '.beads', 'embeddeddolt'), { recursive: true });
  }
  fs.writeFileSync(path.join(workspaceDir, '.beads', 'metadata.json'), JSON.stringify({ backend: 'dolt', dolt_mode: 'embedded' }));
  fs.writeFileSync(path.join(workspaceDir, '.beads', 'embeddeddolt', 'data'), 'v66');
  const calls = [];
  let migrated = false;
  const swapped = path.join(root, 'bd-swapped');
  fs.writeFileSync(swapped, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const configuredPath = () => (swapDuringCopy && fs.readdirSync(root).some((n) => n.startsWith('beads-backup-')) ? swapped : exe);
  const beads = createBeadsAdapter({
    workspaceDir, homeDir: path.join(root, 'home'), scratchDir: path.join(root, 'scratch'), configuredPath, log() {},
    execFile(file, argv, options, callback) {
      const args = argv.filter((a) => a !== '--readonly');
      calls.push(args);
      if (args[0] === 'migrate') {
        assert.ok(fs.readdirSync(root).some((n) => n.startsWith('beads-backup-')), 'the backup exists before bd migrates');
        fs.writeFileSync(path.join(workspaceDir, '.beads', 'embeddeddolt', 'data'), 'v74');
        migrated = true;
      }
      if (args[0] === 'info' && !migrated) setImmediate(() => callback(Object.assign(new Error('exit 1'), { code: 1 }), '', consentRefusal));
      else setImmediate(() => callback(null, args[0] === '--version' ? 'bd version 1.4.0' : args[0] === 'schema' ? '{"schema_version":1}' : '{}', ''));
      return { stdin: { end() {} }, on() {} };
    },
  });
  return { beads, calls, root, workspaceDir };
}

test('upgrading the store backs it up first, migrates it and leaves it ready', async (t) => {
  const { beads, calls, root } = upgradable(t);
  assert.equal((await beads.probe()).state, 'migration-required');
  const out = await beads.upgradeStore();
  assert.equal(out.state.state, 'ready');
  assert.equal(path.dirname(out.backupDir), root);
  assert.equal(fs.readFileSync(path.join(out.backupDir, '.beads', 'embeddeddolt', 'data'), 'utf8'), 'v66', 'the backup is the store before migration');
  assert.deepEqual(calls.find((a) => a[0] === 'migrate'), ['migrate', 'schema']);
});

test('upgrading is refused when the store does not need it', async (t) => {
  const { beads, calls } = adapter(t, { version: '1.4.0' });
  await assert.rejects(() => beads.upgradeStore(), /does not need an upgrade/);
  assert.ok(!calls.some((a) => a[0] === 'migrate'));
});

test('bd changing while the backup is copied stops the upgrade and discards that backup', async (t) => {
  const { beads, calls, root } = upgradable(t, { swapDuringCopy: true });
  assert.equal((await beads.probe()).state, 'migration-required');
  await assert.rejects(() => beads.upgradeStore(), (err) => err.code === 'setup-required');
  assert.ok(!calls.some((a) => a[0] === 'migrate'), 'the changed bd never migrates the store');
  assert.ok(!fs.readdirSync(root).some((n) => n.startsWith('beads-backup-')));
});

test('a symlinked store is backed up as independent data, so the migration cannot change the backup', async (t) => {
  const { beads, calls } = upgradable(t, { linkedData: true });
  assert.equal((await beads.probe()).state, 'migration-required');
  const out = await beads.upgradeStore();
  assert.equal(out.state.state, 'ready');
  const copied = path.join(out.backupDir, '.beads', 'embeddeddolt');
  assert.equal(fs.lstatSync(copied).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(copied, 'data'), 'utf8'), 'v66');
  assert.ok(calls.some((a) => a[0] === 'migrate'));
});

test('a link cycle stops the upgrade and leaves no partial backup', async (t) => {
  const { beads, calls, root, workspaceDir } = upgradable(t);
  fs.symlinkSync(workspaceDir, path.join(workspaceDir, '.beads', 'loop'));
  assert.equal((await beads.probe()).state, 'migration-required');
  await assert.rejects(() => beads.upgradeStore(), /link cycle/);
  assert.ok(!calls.some((a) => a[0] === 'migrate'));
  assert.ok(!fs.readdirSync(root).some((n) => n.startsWith('beads-backup-')));
});

test('a workspace that is itself a symlink is backed up as independent data', async (t) => {
  const { beads, root, workspaceDir } = upgradable(t);
  const actual = path.join(root, 'actual-beads');
  fs.renameSync(workspaceDir, actual);
  fs.symlinkSync(actual, workspaceDir, 'dir');
  assert.equal((await beads.probe()).state, 'migration-required');
  const out = await beads.upgradeStore();
  assert.equal(fs.lstatSync(out.backupDir).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(out.backupDir, '.beads', 'embeddeddolt', 'data'), 'utf8'), 'v66');
  assert.equal(fs.readFileSync(path.join(actual, '.beads', 'embeddeddolt', 'data'), 'utf8'), 'v74');
});

test('the backup folder is reserved atomically and never replaces or deletes an existing one', async (t) => {
  const { beads, root, workspaceDir } = upgradable(t);
  fs.symlinkSync(workspaceDir, path.join(workspaceDir, '.beads', 'loop'));
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:.]/g, '-');
  const other = path.join(root, `beads-backup-${stamp}`);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'keep'), 'someone else');
  assert.equal((await beads.probe()).state, 'migration-required');
  await assert.rejects(() => beads.upgradeStore(), /link cycle/);
  assert.equal(fs.readFileSync(path.join(other, 'keep'), 'utf8'), 'someone else');
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.startsWith('beads-backup-')), [path.basename(other)]);
});
