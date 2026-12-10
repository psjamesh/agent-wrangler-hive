import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { workerBranchName, withWorkerBranch } from '../server/worker-branch.js';

const refOk = name => { try { execFileSync('git', ['check-ref-format', '--branch', name], { stdio: 'ignore' }); return true; } catch { return false; } };

test('worker branch is the cell id without hive- and a slug of its title, cut at a word boundary', () => {
  assert.equal(workerBranchName('hive-to36', "Allow toolbox bootstrap from any machine in the site's pool"), 'to36-allow-toolbox-bootstrap-from-any-machine-in');
  assert.equal(workerBranchName('hive-hznj', 'Give worker branches meaningful names from the cell title'), 'hznj-give-worker-branches-meaningful-names-from');
});

test('worker branch stays git-ref-safe and within its length', () => {
  const cases = [
    ['hive-a1.2', 'Fix: /path/..//to @{x} ~^:?*[ refs.lock'],
    ['HIVE-X', 'Ünïcödé — “quotes” & ED-53: café'],
    ['hive-b', '-leading and trailing-'],
    ['hive-c', 'x'.repeat(80)],
    ['hive-d', ''],
    ['hive-e', undefined],
    ['', '...'],
  ];
  for (const [id, title] of cases) {
    const name = workerBranchName(id, title);
    assert.ok(name.length <= 50, name);
    assert.match(name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(refOk(name), name);
  }
  assert.equal(workerBranchName('hive-a1.2', 'Fix: /path/..//to'), 'a1-2-fix-path-to');
  assert.equal(workerBranchName('hive-c', 'x'.repeat(80)), 'c');
  assert.equal(workerBranchName('hive-d', ''), 'd');
  assert.equal(workerBranchName('ED-53', 'Fix it'), 'ed-53-fix-it');
  assert.equal(workerBranchName('hive-', 'Fix it'), 'work-fix-it');
  assert.equal(workerBranchName('', '...'), 'work');
});

test('only an auto worktree without a branch gets one; the input is not changed', () => {
  const auto = { auto: true, base: 'origin/main' };
  assert.deepEqual(withWorkerBranch(auto, 'hive-a', 'Do it'), { auto: true, base: 'origin/main', branch: 'a-do-it' });
  assert.deepEqual(auto, { auto: true, base: 'origin/main' });
  assert.deepEqual(withWorkerBranch({ auto: true, branch: '  ' }, 'hive-a', 'Do it'), { auto: true, branch: 'a-do-it' });
  for (const kept of [{ auto: true, branch: 'chosen' }, { auto: false }, { branch: 'chosen' }, undefined]) assert.equal(withWorkerBranch(kept, 'hive-a', 'Do it'), kept);
});
