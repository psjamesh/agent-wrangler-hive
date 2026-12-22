import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HiveRuntime } from '../server/runtime.js';
import { collectWatchdog } from '../server/watchdog.js';
import { prReviewStates, reviewFields } from '../server/review-state.js';
import { waitingProjection } from '../server/waiting.js';
import { primaryKind, prReviewWords } from '../public/cell-view.js';

const PR = n => `https://github.com/example/service/pull/${n}`;
const sha = (prefix, fill) => prefix + fill.repeat(40 - prefix.length);
const A = sha('aaaaaa1', '1');
const B = sha('bbbbbb2', '2');
const B_OLD = sha('bbbbbb0', '0');
const B_MID = sha('bbbbbb5', '5');
const C = sha('cccccc3', '3');
const MOVED = sha('dddddd4', '4');

function fixture(t, prs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-per-pr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rt = new HiveRuntime({ env: { AW_DATA_DIR: dir } });
  const now = 300000000;
  const host = { stores: { hive: rt }, sessions: { get: () => ({ status: 'idle' }) }, deliver: async () => ({ mode: 'live' }) };
  rt.metadata.lifetime.attach(rt, host);
  const beads = { root: { id: 'root', status: 'open', evidence: [] }, work: { id: 'work', parentId: 'root', status: 'in_progress', ownerSessionId: 'worker', updatedAt: now, evidence: [] } };
  rt.snapshots = { current: { loadedAt: now, error: null, graph: { beads, edges: [] } }, get graph() { return this.current.graph; } };
  rt.beads.status.state = 'ready';
  rt.metadata.mutate(d => {
    d.cells.cell = { id: 'cell', rootBeadId: 'root', enabled: true, queenSessionId: 'queen' };
    for (const [n, headSha, extra] of prs) d.prLabels[PR(n)] = { url: PR(n), state: 'OPEN', headSha, stateCheckedAt: now, checks: 'green', isDraft: false, associations: [{ cellId: 'cell', beadId: 'work', kind: 'binding' }], ...extra };
  });
  const approval = (commit, at, extra = {}) => ({ commit, verdict: { by: 'reviewer', value: 'approved', at }, ...extra });
  return {
    rt, host, now, approval,
    review: (id, record) => rt.metadata.mutate(d => { d.reviews[id] = { id, cellId: 'cell', workBeadId: 'work', reviewerSessionId: 'reviewer', createdAt: now - 10000, ...record }; }),
    fields: () => reviewFields(rt, 'work'),
    states: () => Object.fromEntries(prReviewStates(rt.metadata.read(), 'work').map(pr => [pr.url, pr.state])),
    flags: () => collectWatchdog(rt, host, rt.metadata.cell('cell'), now).filter(x => x.kind === 'stale_approval'),
    projected: () => Object.fromEntries(waitingProjection(rt, rt.metadata.cell('cell'), new Set(['work'])).pullRequests.map(pr => [pr.url, pr])),
  };
}

function legacyShape(f) {
  f.review('cancelled', { state: 'cancelled', commit: A, createdAt: f.now - 20000, summary: 'replaced' });
  f.review('main', {
    state: 'approved', round: 5, ...f.approval(B, f.now - 1000), prUrl: PR(3),
    history: [
      { round: 1, ...f.approval(A, f.now - 9000) },
      { round: 2, ...f.approval(B_OLD, f.now - 8000) },
      { round: 3, ...f.approval(C, f.now - 7000) },
      { round: 4, commit: B_MID, verdict: { by: 'reviewer', value: 'changes_requested', at: f.now - 6000 } },
    ],
  });
}

test('several PRs each approved at their own head show approved and nothing stale, including the legacy record shape', t => {
  const f = fixture(t, [[1, A], [2, B, { previousHeads: [B_MID, B_OLD] }], [3, C]]);
  legacyShape(f);
  assert.deepEqual(f.states(), { [PR(1)]: 'approved', [PR(2)]: 'approved', [PR(3)]: 'approved' });
  const fields = f.fields();
  assert.equal(fields.reviewState, 'approved');
  assert.equal(fields.reviewStale, undefined);
  assert.deepEqual(fields.reviewPrs.map(pr => [pr.url, pr.commit, pr.round]), [[PR(1), A, 1], [PR(2), B, 5], [PR(3), C, 3]]);
  assert.equal(primaryKind({ status: 'in_progress', ...fields }, [], []), 'approved');
  assert.deepEqual(f.flags(), []);
  for (const pr of Object.values(f.projected())) assert.equal(pr.reviewStale, undefined, pr.url);
});

test('moving one PR head marks only that PR stale', t => {
  const f = fixture(t, [[1, A], [2, MOVED, { previousHeads: [B, B_MID, B_OLD] }], [3, C]]);
  legacyShape(f);
  assert.deepEqual(f.states(), { [PR(1)]: 'approved', [PR(2)]: 'stale', [PR(3)]: 'approved' });
  const fields = f.fields();
  assert.equal(fields.reviewState, 'stale');
  assert.deepEqual(fields.reviewStale.prs.map(pr => [pr.url, pr.approved, pr.head]), [[PR(2), B, MOVED]]);
  const [flag] = f.flags();
  assert.equal(flag.pr_url, PR(2));
  assert.equal(flag.review_id, 'main');
  assert.match(flag.reason, /approved at bbbbbb2; head now dddddd4/);
  assert.doesNotMatch(flag.reason, /pull\/[13]/);
  const projected = f.projected();
  assert.match(projected[PR(2)].reviewStale, /head now dddddd4/);
  assert.equal(projected[PR(1)].reviewStale, undefined);
  assert.equal(projected[PR(3)].reviewStale, undefined);
});

test('an older PR moving is caught from its own history round', t => {
  const f = fixture(t, [[1, MOVED, { previousHeads: [A] }], [2, B], [3, C]]);
  legacyShape(f);
  assert.deepEqual(f.states(), { [PR(1)]: 'stale', [PR(2)]: 'approved', [PR(3)]: 'approved' });
  assert.equal(f.flags()[0].pr_url, PR(1));
});

test('a PR with no review keeps the cell from showing approved and is named', t => {
  const f = fixture(t, [[1, A], [2, B]]);
  f.review('r', { state: 'approved', ...f.approval(A, f.now - 1000) });
  const fields = f.fields();
  assert.equal(fields.reviewState, 'partly_approved');
  assert.deepEqual(fields.reviewPrs.map(pr => [pr.url, pr.state]), [[PR(1), 'approved'], [PR(2), 'unreviewed']]);
  assert.equal(primaryKind({ status: 'in_progress', ...fields }, [], []), null);
  assert.deepEqual(f.flags(), []);
});

test('a later changes_requested on another PR shows changes requested', t => {
  const f = fixture(t, [[1, A], [2, B]]);
  f.review('r', { state: 'approved', round: 2, ...f.approval(A, f.now - 1000), history: [{ round: 1, commit: B, verdict: { by: 'reviewer', value: 'changes_requested', at: f.now - 2000 } }] });
  assert.equal(f.fields().reviewState, 'changes_requested');
  assert.deepEqual(f.states(), { [PR(1)]: 'approved', [PR(2)]: 'changes_requested' });
});

test('an open round on one PR leaves another PR approved and reports the round', t => {
  const f = fixture(t, [[1, A], [2, B]]);
  f.review('r', { state: 'in_review', round: 2, commit: B, requestedAt: f.now - 500, history: [{ round: 1, ...f.approval(A, f.now - 1000) }] });
  assert.deepEqual(f.states(), { [PR(1)]: 'approved', [PR(2)]: 'in_review' });
  assert.equal(f.fields().reviewState, 'in_review');
});

test('a verdict given before its head was observed is attributed once it is', t => {
  const f = fixture(t, [[1, A], [2, B_OLD]]);
  f.review('r', { state: 'approved', round: 2, ...f.approval(B, f.now - 1000), history: [{ round: 1, ...f.approval(A, f.now - 2000) }] });
  assert.deepEqual(f.states(), { [PR(1)]: 'approved', [PR(2)]: 'unreviewed' }, 'an unattributed approval is compared with no PR');
  assert.equal(f.fields().reviewStale, undefined);
  f.rt.metadata.mutate(d => Object.assign(d.prLabels[PR(2)], { headSha: B, previousHeads: [B_OLD] }));
  assert.deepEqual(f.states(), { [PR(1)]: 'approved', [PR(2)]: 'approved' });
  assert.equal(f.fields().reviewState, 'approved');
});

test('a single-PR cell keeps its legacy record without a PR URL', t => {
  const f = fixture(t, [[1, MOVED]]);
  f.review('r', { state: 'approved', ...f.approval(A.slice(0, 7), f.now - 1000) });
  assert.deepEqual(f.states(), { [PR(1)]: 'stale' });
  assert.match(f.fields().reviewStale.text, /approved at aaaaaa1; head now dddddd4/);
  f.rt.metadata.mutate(d => { d.prLabels[PR(1)].headSha = A; });
  assert.equal(f.fields().reviewState, 'approved');
});

test('the cell detail names each PR review state', () => {
  assert.equal(prReviewWords({ state: 'approved', commit: A }), 'approved at aaaaaa1');
  assert.equal(prReviewWords({ state: 'stale', text: 'approved at aaaaaa1; head now dddddd4, re-review needed' }), 'stale: approved at aaaaaa1; head now dddddd4, re-review needed');
  assert.equal(prReviewWords({ state: 'unreviewed' }), 'not reviewed');
  assert.equal(prReviewWords({ state: 'changes_requested' }), 'changes requested');
});

test('an approval already stale in a history round keeps its baseline and is not compared', async t => {
  const { createApprovalFollow } = await import('../server/approval-follow.js');
  const f = fixture(t, [[1, MOVED, { previousHeads: [A] }], [2, B]]);
  f.review('r', { state: 'approved', round: 2, ...f.approval(B, f.now - 1000), history: [{ round: 1, ...f.approval(A, f.now - 2000) }] });
  let comparisons = 0;
  const follow = createApprovalFollow({ runtime: f.rt, host: f.host, compare: async () => { comparisons++; throw Object.assign(new Error('moved'), { code: 'moved' }); } });
  await follow.run();
  assert.equal(f.rt.metadata.read().reviews.r.follow.state, 'baseline');
  await follow.run();
  assert.equal(comparisons, 0);
});

test('a merge-wait handoff for an unreviewed PR never borrows another PR approval', async t => {
  const { mergeWaitSubject } = await import('../server/merge-wait.js');
  const f = fixture(t, [[1, A], [2, B]]);
  f.review('r', { state: 'approved', ...f.approval(A, f.now - 1000) });
  const handoff = url => mergeWaitSubject(f.rt.metadata.read(), { id: 'work', evidence: [{ kind: 'merge-wait', url, at: new Date(f.now).toISOString() }] });
  assert.equal(handoff(PR(2)).review, null);
  assert.equal(handoff(PR(1)).review.commit, A);
  assert.equal(handoff(PR(1)).head, A);
});
