import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { prRepository, runGh } from './pr-labels.js';
import { withLock } from './ops.js';

const SHA = /^[a-f0-9]{40}$/;
const short = sha => sha.slice(0, 7);
const PAIR = /^\s*(?:\d+|-+):\s+(?:[0-9a-f]+|-+)\s+[=!<>]\s+(?:\d+|-+):\s+(?:[0-9a-f]+|-+)/;
const SAME = /^\s*\d+:\s+[0-9a-f]+\s+=\s+\d+:\s+[0-9a-f]+/;
const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };

export function runGit(args, { cwd, timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024, env: ENV }, (error, stdout, stderr) => {
      if (error) { error.stderr = stderr; reject(error); }
      else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}

export function parseRangeDiff(output) {
  const lines = String(output).split('\n').filter(line => line.trim());
  const pairs = lines.filter(line => PAIR.test(line));
  return { pure: pairs.length > 0 && pairs.length === lines.length && pairs.every(line => SAME.test(line)), commits: pairs.length };
}

function validBranch(name) {
  return typeof name === 'string' && /^[A-Za-z0-9._/-]{1,200}$/.test(name) && !name.startsWith('-') && !name.startsWith('/') && !name.endsWith('/')
    && !name.endsWith('.lock') && !name.includes('..') && !name.includes('//') && !name.split('/').some(part => part.startsWith('.'));
}

async function ensureCache(dir, url, git) {
  if (fs.existsSync(path.join(dir, 'HEAD'))) return;
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const staging = `${dir}.${process.pid}.${Date.now()}.tmp`;
  await git(['init', '--bare', '-q', staging]);
  for (const args of [['remote.origin.url', url], ['remote.origin.promisor', 'true'], ['remote.origin.partialclonefilter', 'blob:none'], ['credential.helper', ''], ['gc.auto', '0']]) {
    await git(['config', ...args], { cwd: staging });
  }
  await git(['config', '--add', 'credential.helper', '!gh auth git-credential'], { cwd: staging });
  fs.renameSync(staging, dir);
}

// A pure rebase replays the approved commits unchanged onto a newer base:
// `git range-diff` against the current base tip pairs every commit as `=`.
export async function compareRebase({ cacheRoot, prUrl, oldHead, newHead, git = runGit, gh = runGh, remoteUrl = repo => `https://github.com/${repo}.git` }) {
  const repo = prRepository(prUrl);
  if (!repo || repo.split('/').some(part => part.startsWith('.'))) throw new Error('The PR URL does not name a GitHub repository.');
  if (!SHA.test(oldHead || '') || !SHA.test(newHead || '')) throw new Error('Both heads must be full commit SHAs.');
  const pr = JSON.parse(await gh(['pr', 'view', prUrl, '--json', 'baseRefName,headRefOid']));
  if (pr?.headRefOid?.toLowerCase() !== newHead) throw Object.assign(new Error(`The PR head is now ${String(pr?.headRefOid).slice(0, 7)}, not ${newHead.slice(0, 7)}.`), { code: 'moved' });
  if (!validBranch(pr.baseRefName)) throw new Error('The PR base branch name is not usable.');
  const dir = path.join(cacheRoot, `${repo.replace('/', '__')}.git`);
  return withLock(`range-diff:${dir}`, async () => {
    await ensureCache(dir, remoteUrl(repo), git);
    await git(['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--filter=blob:none', 'origin', oldHead, newHead, `+refs/heads/${pr.baseRefName}:refs/hive/base`], { cwd: dir, timeout: 300000 });
    const baseSha = (await git(['rev-parse', '--verify', 'refs/hive/base^{commit}'], { cwd: dir })).trim();
    for (const head of [oldHead, newHead]) {
      const merges = Number((await git(['rev-list', '--merges', '--count', `refs/hive/base..${head}`], { cwd: dir })).trim());
      if (merges) return { pure: false, commits: 0, merges, output: `${short(head)} contains ${merges} merge commit${merges === 1 ? '' : 's'} not on ${pr.baseRefName}; git range-diff cannot verify merges.`, baseRef: pr.baseRefName, baseSha };
    }
    const output = await git(['range-diff', '--no-color', 'refs/hive/base', oldHead, newHead], { cwd: dir, timeout: 300000 });
    return { ...parseRangeDiff(output), output: output.trim(), baseRef: pr.baseRefName, baseSha };
  });
}
