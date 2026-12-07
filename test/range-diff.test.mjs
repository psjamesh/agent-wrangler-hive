import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { compareRebase, parseRangeDiff } from '../server/range-diff.js';

const PR = 'https://github.com/example/app/pull/7';

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-range-diff-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'src');
  const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: src, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.mkdirSync(src);
  git('init', '-q', '-b', 'main');
  git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  git('config', 'uploadpack.allowFilter', 'true');
  const write = (file, text) => fs.writeFileSync(path.join(src, file), text);
  const commit = (message) => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
  write('a.txt', 'one\ntwo\nthree\n'); write('b.txt', 'base\n'); commit('Base');
  git('checkout', '-q', '-b', 'feature');
  write('a.txt', 'one\nTWO\nthree\n'); commit('Change two');
  write('c.txt', 'new\n'); const oldHead = commit('Add c');
  git('checkout', '-q', 'main');
  return { root, src, git, write, commit, oldHead };
}

function compare(r, newHead, extra = {}) {
  return compareRebase({
    cacheRoot: path.join(r.root, 'cache'), prUrl: PR, oldHead: r.oldHead, newHead,
    gh: async () => JSON.stringify({ baseRefName: 'main', headRefOid: newHead }),
    remoteUrl: () => `file://${r.src}`, ...extra,
  });
}

test('identical patches on a newer base are a pure rebase', async t => {
  const r = repo(t);
  r.write('b.txt', 'base\nupstream\n'); r.commit('Upstream');
  r.git('checkout', '-q', '-b', 'rebased', r.oldHead);
  r.git('rebase', '-q', 'main');
  const result = await compare(r, r.git('rev-parse', 'HEAD'));
  assert.equal(result.pure, true);
  assert.equal(result.commits, 2);
  assert.equal(result.baseRef, 'main');
  assert.equal(result.baseSha, r.git('rev-parse', 'main'));
  assert.match(result.output, /1: {2}[0-9a-f]+ = 1: {2}[0-9a-f]+ Change two/);
});

test('a rebase whose conflicts had to be resolved is a content change', async t => {
  const r = repo(t);
  r.write('a.txt', 'one\nzwei\nthree\n'); r.commit('Upstream edits two');
  r.git('checkout', '-q', '-b', 'rebased', r.oldHead);
  assert.throws(() => r.git('rebase', '-q', 'main'));
  r.write('a.txt', 'one\nZWEI-TWO\nthree\n');
  r.git('add', 'a.txt');
  r.git('-c', 'core.editor=true', 'rebase', '--continue');
  const result = await compare(r, r.git('rev-parse', 'HEAD'));
  assert.equal(result.pure, false);
  assert.match(result.output, /Change two/);
  assert.match(result.output, /= 2: +[0-9a-f]+ Add c/);
});

test('an added commit after the rebase is a content change', async t => {
  const r = repo(t);
  r.write('b.txt', 'base\nupstream\n'); r.commit('Upstream');
  r.git('checkout', '-q', '-b', 'rebased', r.oldHead);
  r.git('rebase', '-q', 'main');
  r.write('d.txt', 'more\n');
  const result = await compare(r, r.commit('Add d'));
  assert.equal(result.pure, false);
});

test('a merge carrying unreviewed content is never a pure rebase', async t => {
  const r = repo(t);
  r.write('b.txt', 'base\nupstream\n'); r.commit('Upstream');
  r.git('checkout', '-q', '-b', 'merged', r.oldHead);
  r.git('merge', '-q', '--no-ff', '--no-commit', 'main');
  r.write('sneaky.txt', 'unreviewed\n');
  r.git('add', 'sneaky.txt');
  r.git('commit', '-q', '-m', 'Merge main');
  const result = await compare(r, r.git('rev-parse', 'HEAD'));
  assert.equal(result.pure, false);
  assert.equal(result.merges, 1);
  assert.match(result.output, /merge commit/);
});

test('an approved head with a merge is not carried even when its replacement re-resolves the merge', async t => {
  const r = repo(t);
  r.write('a.txt', 'one\nzwei\nthree\n'); r.commit('Upstream edits two');
  r.git('checkout', '-q', '-b', 'approved', r.oldHead);
  assert.throws(() => r.git('merge', '-q', 'main'));
  r.write('a.txt', 'one\nTWO-zwei\nthree\n'); r.git('add', 'a.txt'); r.git('commit', '-q', '-m', 'Merge main');
  const approved = r.git('rev-parse', 'HEAD');
  r.git('checkout', '-q', '-b', 'remerged', r.oldHead);
  assert.throws(() => r.git('merge', '-q', 'main'));
  r.write('a.txt', 'one\nsomething else\nthree\n'); r.git('add', 'a.txt'); r.git('commit', '-q', '-m', 'Merge main');
  const result = await compare(r, r.git('rev-parse', 'HEAD'), { oldHead: approved });
  assert.equal(result.pure, false);
  assert.equal(result.merges, 1);
});

test('an unreachable old head or a moved PR head cannot be compared', async t => {
  const r = repo(t);
  const newHead = r.git('rev-parse', 'feature');
  await assert.rejects(compare(r, newHead, { oldHead: 'f'.repeat(40) }));
  await assert.rejects(compare(r, newHead, { gh: async () => JSON.stringify({ baseRefName: 'main', headRefOid: 'e'.repeat(40) }) }), /head is now/);
  await assert.rejects(compare(r, newHead, { gh: async () => JSON.stringify({ baseRefName: '../x', headRefOid: newHead }) }), /base branch/);
  await assert.rejects(compare(r, 'abc'), /full commit/);
});

test('range-diff output is pure only when every pair is identical', () => {
  assert.deepEqual(parseRangeDiff('1:  aaaaaaa = 1:  bbbbbbb One\n2:  ccccccc = 2:  ddddddd Two\n'), { pure: true, commits: 2 });
  assert.equal(parseRangeDiff('1:  aaaaaaa ! 1:  bbbbbbb One\n    @@ a.txt\n').pure, false);
  assert.equal(parseRangeDiff('1:  aaaaaaa = 1:  bbbbbbb One\n-:  ------- > 2:  ddddddd Two\n').pure, false);
  assert.equal(parseRangeDiff('1:  aaaaaaa < -:  ------- One\n').pure, false);
  assert.equal(parseRangeDiff('').pure, false);
});
