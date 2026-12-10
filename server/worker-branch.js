const MAX_BRANCH = 50;

function words(value) {
  return String(value || '').toLowerCase().replace(/['’][a-z]+/g, '').match(/[a-z0-9]+/g) || [];
}

export function workerBranchName(beadId, title, max = MAX_BRANCH) {
  const id = words(String(beadId || '').replace(/^hive-/i, '')).join('-').slice(0, max).replace(/-+$/, '') || 'work';
  let branch = id;
  for (const word of words(title)) {
    if (branch.length + 1 + word.length > max) break;
    branch += `-${word}`;
  }
  return branch;
}

export function withWorkerBranch(worktree, beadId, title) {
  if (!worktree || worktree.auto !== true || (typeof worktree.branch === 'string' && worktree.branch.trim())) return worktree;
  return { ...worktree, branch: workerBranchName(beadId, title) };
}
