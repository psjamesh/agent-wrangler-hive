import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBeadsAdapter, MISSING_GRACE_MS } from '../server/beads.js';
import { HiveRuntime, BD_RETRY_MS } from '../server/runtime.js';

const consentRefusal = 'Error: database is at v66, binary expects v74. Run "bd migrate schema" to upgrade.';

// A store whose bd answers like 1.3.4 (ready) or 1.4.0 (needs the one-way
// upgrade), switched by `world.version`; nothing real is ever started.
function fixture(t, { installed = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-bd-watch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const exe = path.join(root, 'bin', 'bd');
  fs.mkdirSync(path.dirname(exe));
  const world = { version: '1.3.4', migrated: false, hold: null };
  const install = (version) => {
    fs.rmSync(exe, { force: true });
    fs.writeFileSync(exe, `#!/bin/sh\n# ${version}\nexit 1\n`, { mode: 0o700 });
    world.version = version;
  };
  if (installed) install('1.3.4');
  const workspaceDir = path.join(root, 'store');
  fs.mkdirSync(path.join(workspaceDir, '.beads'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.beads', 'metadata.json'), JSON.stringify({ backend: 'dolt', dolt_mode: 'embedded' }));
  const calls = [];
  const beads = createBeadsAdapter({
    workspaceDir, homeDir: path.join(root, 'home'), scratchDir: path.join(root, 'scratch'), configuredPath: () => exe, log() {},
    execFile(file, argv, options, callback) {
      const args = argv.filter((a) => a !== '--readonly');
      calls.push(args);
      const done = (err, out, errOut = '') => setImmediate(() => callback(err, out, errOut));
      const needsUpgrade = world.version === '1.4.0' && !world.migrated;
      if (args[0] === 'migrate') {
        const finish = () => { world.migrated = true; done(null, '{}'); };
        if (world.hold) world.hold.push(finish); else finish();
      } else if (args[0] === 'info' && needsUpgrade) done(Object.assign(new Error('exit 1'), { code: 1 }), '', consentRefusal);
      else done(null, args[0] === '--version' ? `bd version ${world.version}` : args[0] === 'schema' ? '{"schema_version":1}' : '{}');
      return { stdin: { end() {} }, on() {} };
    },
  });
  const refreshes = [];
  const rt = Object.create(HiveRuntime.prototype);
  Object.assign(rt, {
    host: {}, beads, log() {},
    metadata: { lifetime: { isCurrent: () => true, assertCurrent() {} } },
    snapshots: { refresh: async () => { refreshes.push(beads.status.state); } },
  });
  return { root, exe, world, install, beads, calls, rt, refreshes };
}

test('the probe records the binary it checked, so a reinstall shows as a change without starting bd', async (t) => {
  const f = fixture(t);
  assert.equal((await f.beads.probe()).state, 'ready');
  assert.equal(f.beads.binaryChanged(), false);
  f.install('1.4.0');
  assert.equal(f.beads.binaryChanged(), true);
  const before = f.calls.length;
  f.beads.binaryChanged();
  assert.equal(f.calls.length, before, 'checking for a change starts no bd');
  assert.equal((await f.beads.probe()).state, 'migration-required');
  assert.equal(f.beads.binaryChanged(), false);
});

test('installing bd where none was found is a change', async (t) => {
  const f = fixture(t, { installed: false });
  assert.equal((await f.beads.probe()).state, 'missing-binary');
  assert.equal(f.beads.binaryChanged(), false);
  f.install('1.3.4');
  assert.equal(f.beads.binaryChanged(), true);
});

test('the state records when it was entered, kept across rechecks of the same state', async (t) => {
  const f = fixture(t);
  f.install('1.4.0');
  const first = await f.beads.probe();
  assert.equal(first.state, 'migration-required');
  assert.ok(first.since > 0);
  await new Promise((r) => setTimeout(r, 5));
  const again = await f.beads.probe();
  assert.equal(again.since, first.since);
  assert.ok(again.checkedAt >= first.checkedAt);
  f.install('1.3.4');
  const ready = await f.beads.probe();
  assert.equal(ready.state, 'ready');
  assert.ok(ready.since > first.since);
});

test('a ready, unchanged bd is never started by the watcher', async (t) => {
  const f = fixture(t);
  await f.beads.probe();
  f.calls.length = 0;
  for (let i = 0; i < 5; i += 1) assert.equal(await f.rt.watchBd(Date.now() + i * BD_RETRY_MS * 2), false);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.refreshes, []);
});

test('the watcher notices bd being upgraded under a ready store, without Recheck', async (t) => {
  const f = fixture(t);
  await f.beads.probe();
  f.install('1.4.0');
  assert.equal(await f.rt.watchBd(), true);
  assert.equal(f.beads.status.state, 'migration-required');
  assert.deepEqual(f.refreshes, [], 'a store that is not ready is not read');
});

test('missing-binary is not sticky: installing bd makes the store ready without Recheck', async (t) => {
  const f = fixture(t, { installed: false });
  await f.beads.probe();
  assert.equal(f.beads.status.state, 'missing-binary');
  f.install('1.3.4');
  let scheduled = 0;
  f.rt.pickup = { schedule: () => { scheduled += 1; } };
  assert.equal(await f.rt.watchBd(), true);
  assert.equal(f.beads.status.state, 'ready');
  assert.deepEqual(f.refreshes, ['ready']);
  assert.equal(scheduled, 1);
});

test('while not ready the watcher retries slowly, catching a store fixed by hand', async (t) => {
  const f = fixture(t);
  f.install('1.4.0');
  await f.beads.probe();
  const checkedAt = f.beads.status.checkedAt;
  f.calls.length = 0;
  assert.equal(await f.rt.watchBd(checkedAt + BD_RETRY_MS - 1), false);
  assert.deepEqual(f.calls, []);
  f.world.migrated = true;
  assert.equal(await f.rt.watchBd(checkedAt + BD_RETRY_MS), true);
  assert.equal(f.beads.status.state, 'ready');
});

test('the watcher stays out of the way of an upgrade, which completes', async (t) => {
  const f = fixture(t);
  f.install('1.4.0');
  await f.beads.probe();
  f.world.hold = [];
  const upgrade = f.beads.upgradeStore();
  for (let i = 0; i < 1000 && !f.world.hold.length; i += 1) await new Promise(setImmediate);
  assert.equal(f.world.hold.length, 1, 'the upgrade reached bd migrate');
  assert.equal(f.beads.setupBusy, true);
  assert.equal(await f.rt.watchBd(Date.now() + BD_RETRY_MS * 2), false, 'no recheck during the upgrade');
  const concurrent = f.beads.probe();
  f.world.hold.shift()();
  const out = await upgrade;
  assert.equal(out.state.state, 'ready');
  assert.equal((await concurrent).state, 'ready');
  assert.equal(f.beads.setupBusy, false);
});

test('the watcher does nothing once Hive is detached', async (t) => {
  const f = fixture(t);
  await f.beads.probe();
  f.install('1.4.0');
  f.rt.host = null;
  assert.equal(await f.rt.watchBd(), false);
  assert.equal(f.beads.status.state, 'ready');
});

test('a missing bd sends the board one new graph when its prompt falls due', async (t) => {
  const f = fixture(t, { installed: false });
  await f.beads.probe();
  let changes = 0;
  f.rt.changed = () => { changes += 1; };
  const since = f.beads.status.since;
  await f.rt.watchBd(since + MISSING_GRACE_MS - 1);
  assert.equal(changes, 0);
  await f.rt.watchBd(since + MISSING_GRACE_MS);
  await f.rt.watchBd(since + MISSING_GRACE_MS + 15000);
  assert.equal(changes, 1);
});
