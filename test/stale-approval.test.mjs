import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HiveRuntime } from '../server/runtime.js';
import { collectWatchdog } from '../server/watchdog.js';
import { reviewFields, staleApprovals } from '../server/review-state.js';
import { waitingProjection } from '../server/waiting.js';
import { slimBead } from '../server/bead-detail.js';
import { prState } from '../public/waiting-model.js';
import { primaryKind, markWords } from '../public/cell-view.js';

const URL = 'https://github.com/example/desktop/pull/4884';
const APPROVED = 'cb1535e' + '1'.repeat(33);
const MOVED = 'ec57ebb' + '2'.repeat(33);

function fixture(t, { headSha, reviewCommit = APPROVED.slice(0, 7), prState: state = 'OPEN' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-stale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rt = new HiveRuntime({ env: { AW_DATA_DIR: dir } });
  const now = 200000000;
  const host = { stores: { hive: rt }, sessions: { get: () => ({ status: 'idle' }) }, deliver: async () => ({ mode: 'live' }) };
  rt.metadata.lifetime.attach(rt, host);
  const beads = { root: { id: 'root', status: 'open', evidence: [] }, work: { id: 'work', parentId: 'root', status: 'in_progress', ownerSessionId: 'worker', updatedAt: now, evidence: [] } };
  rt.snapshots = { current: { loadedAt: now, error: null, graph: { beads, edges: [] } }, get graph() { return this.current.graph; } };
  rt.beads.status.state = 'ready';
  rt.metadata.mutate(d => {
    d.cells.cell = { id: 'cell', rootBeadId: 'root', enabled: true, queenSessionId: 'queen' };
    d.reviews.r = { id: 'r', cellId: 'cell', workBeadId: 'work', reviewerSessionId: 'reviewer', state: 'approved', commit: reviewCommit, verdict: { by: 'reviewer', value: 'approved', at: now - 1000 }, createdAt: now - 5000 };
    d.prLabels[URL] = { url: URL, state, headSha, stateCheckedAt: now, checks: 'green', isDraft: false, associations: [{ cellId: 'cell', beadId: 'work' }],
      humanAttention: headSha ? { state: 'ready', headSha, reason: 'Ready to merge', at: now } : null };
  });
  return { rt, host, now, cell: () => rt.metadata.cell('cell'), doc: () => rt.metadata.read() };
}

test('matching head keeps the approval current', t => {
  const f = fixture(t, { headSha: APPROVED });
  assert.equal(staleApprovals(f.doc(), 'work'), null);
  const fields = reviewFields(f.rt, 'work');
  assert.equal(fields.reviewState, 'approved');
  assert.equal(fields.reviewStale, undefined);
  const [pr] = waitingProjection(f.rt, f.cell(), new Set(['work'])).pullRequests;
  assert.equal(pr.reviewStale, undefined);
  assert.equal(prState(pr, f.now), 'ready');
  assert.equal(primaryKind({ status: 'in_progress', ...fields }, [], []), 'approved');
  assert.ok(!collectWatchdog(f.rt, f.host, f.cell(), f.now).some(x => x.kind === 'stale_approval'));
});

test('moved head marks the approval stale everywhere and names both SHAs', t => {
  const f = fixture(t, { headSha: MOVED });
  const text = 'approved at cb1535e; head now ec57ebb, re-review needed';
  const fields = reviewFields(f.rt, 'work');
  assert.equal(fields.reviewState, 'stale');
  assert.deepEqual(fields.reviewStale, { url: URL, approved: 'cb1535e', head: MOVED, text, prs: [{ url: URL, approved: 'cb1535e', head: MOVED, text }] });
  const slim = slimBead(f.rt, f.rt.snapshots.graph, 'work');
  assert.equal(slim.reviewState, 'stale');
  assert.equal(slim.reviewStale.text, text);
  const [pr] = waitingProjection(f.rt, f.cell(), new Set(['work'])).pullRequests;
  assert.equal(pr.reviewStale, text);
  assert.equal(prState(pr, f.now), 'working', 'a ready report on a moved head is not ready to ship');
  const bead = { status: 'in_progress', ...fields };
  assert.equal(primaryKind(bead, [], []), 'review-stale');
  assert.equal(markWords('review-stale', bead), `Approval stale: ${text}`);
  const flag = collectWatchdog(f.rt, f.host, f.cell(), f.now).find(x => x.kind === 'stale_approval');
  assert.ok(flag);
  assert.equal(flag.bead_id, 'work');
  assert.equal(flag.pr_url, URL);
  assert.equal(flag.review_id, 'r');
  assert.match(flag.reason, /approved at cb1535e; head now ec57ebb/);
});

test('unknown head makes no stale claim', t => {
  for (const options of [{ headSha: null }, { headSha: 'not-a-sha' }, { headSha: MOVED, prState: 'MERGED' }]) {
    const f = fixture(t, options);
    const fields = reviewFields(f.rt, 'work');
    assert.equal(fields.reviewState, 'approved', JSON.stringify(options));
    assert.equal(fields.reviewStale, undefined);
    assert.ok(!collectWatchdog(f.rt, f.host, f.cell(), f.now).some(x => x.kind === 'stale_approval'));
  }
});

test('a head observed before the verdict is treated as unknown', t => {
  const f = fixture(t, { headSha: MOVED });
  f.rt.metadata.mutate(d => { d.prLabels[URL].stateCheckedAt = f.now - 2000; });
  assert.equal(reviewFields(f.rt, 'work').reviewState, 'approved');
});

test('another PR linked through the same builder session never makes the approval stale', t => {
  const OTHER = 'https://github.com/example/desktop/pull/4885';
  const link = (f, headSha, extra = {}) => f.rt.metadata.mutate(d => { d.prLabels[OTHER] = { url: OTHER, state: 'OPEN', headSha, stateCheckedAt: f.now, associations: [{ cellId: 'cell', beadId: 'work', kind: 'binding' }], ...extra }; });
  const f = fixture(t, { headSha: APPROVED });
  link(f, MOVED);
  const fields = reviewFields(f.rt, 'work');
  assert.equal(fields.reviewState, 'partly_approved', 'the unreviewed PR keeps the cell from showing approved');
  assert.equal(fields.reviewStale, undefined);
  assert.deepEqual(fields.reviewPrs.map(pr => [pr.url, pr.state]), [[URL, 'approved'], [OTHER, 'unreviewed']]);
  const prs = Object.fromEntries(waitingProjection(f.rt, f.cell(), new Set(['work'])).pullRequests.map(pr => [pr.url, pr]));
  assert.equal(prs[URL].reviewStale, undefined);
  assert.equal(prs[OTHER].reviewStale, undefined);
  assert.ok(!collectWatchdog(f.rt, f.host, f.cell(), f.now).some(x => x.kind === 'stale_approval'));

  const OTHER_HEAD = 'abcdef0' + '3'.repeat(33);
  const g = fixture(t, { headSha: MOVED });
  link(g, OTHER_HEAD);
  assert.equal(reviewFields(g.rt, 'work').reviewStale, undefined, 'an approval seen on no PR is compared with none of several PRs');
  g.rt.metadata.mutate(d => { d.prLabels[URL].previousHeads = [APPROVED]; });
  const projected = Object.fromEntries(waitingProjection(g.rt, g.cell(), new Set(['work'])).pullRequests.map(pr => [pr.url, pr]));
  assert.match(projected[URL].reviewStale, /head now ec57ebb/, 'the PR that was seen at the approved head is the subject');
  assert.equal(projected[OTHER].reviewStale, undefined);
  link(g, null);
  g.rt.metadata.mutate(d => { d.prLabels[URL].previousHeads = []; });
  assert.equal(reviewFields(g.rt, 'work').reviewStale, undefined, 'an approval seen on no PR makes no claim while another PR head is unknown');

  const h = fixture(t, { headSha: MOVED });
  link(h, APPROVED.replace('cb1535e', 'dddddd0'));
  h.rt.metadata.mutate(d => { d.reviews.r.prUrl = URL; });
  assert.deepEqual(reviewFields(h.rt, 'work').reviewStale.prs.map(pr => pr.url), [URL], 'a pinned PR is the only subject');
});

test('a stale cell is not counted as ready through its matching PR, and the map always says stale', async t => {
  const { beadTile } = await import('../public/cell-view.js');
  const { cellMetrics } = await import('../public/cell-metrics.js');
  const model = await import('../public/model.js');
  const OTHER = 'https://github.com/example/desktop/pull/4885';
  const f = fixture(t, { headSha: APPROVED });
  f.rt.metadata.mutate(d => {
    d.prLabels[OTHER] = { url: OTHER, state: 'OPEN', headSha: MOVED, stateCheckedAt: f.now, associations: [{ cellId: 'cell', beadId: 'work' }] };
    Object.assign(d.reviews.r, { round: 2, commit: 'fedcba9', prUrl: OTHER, history: [{ round: 1, commit: APPROVED.slice(0, 7), prUrl: URL, verdict: { by: 'reviewer', value: 'approved', at: f.now - 3000 } }] });
  });
  const projected = waitingProjection(f.rt, f.cell(), new Set(['work'])).pullRequests;
  const matching = projected.find(pr => pr.url === URL);
  assert.equal(matching.reviewStale, undefined);
  assert.equal(matching.approvalStale, true);
  const now = Date.now();
  const pullRequests = projected.map(pr => ({ ...pr, stateCheckedAt: now }));
  const bead = { id: 'work', parentId: 'root', title: 'Ship change', kind: 'work', status: 'in_progress', ...reviewFields(f.rt, 'work') };
  const cell = { id: 'cell', enabled: true, taskId: 'task', rootBeadId: 'root', queenSessionId: 'queen', bindings: [], requests: {}, pullRequests };
  const hive = { cells: { cell }, beads: { root: { id: 'root', kind: 'goal' }, work: bead }, edges: [] };
  const ctx = { hive, graph: { sessions: [{ sessionId: 'queen', status: 'idle' }] } };
  assert.equal(prState(pullRequests.find(pr => pr.url === URL), now), 'working');
  assert.equal(cellMetrics(ctx, cell).prNeeds, 0);
  const tile = () => beadTile({ ...ctx }, bead, { cellId: 'cell', x: 0, y: 0, layout: { groupHeads: [], parentHead: {}, halo: {}, rootId: 'root' } }, model.childrenMap(hive.beads));
  assert.deepEqual(tile().marks.map(m => m.kind), ['review-stale']);
  assert.doesNotMatch(tile().title, /needs review or merge/);

  cell.requests.input = { id: 'input', audience: 'human', state: 'open', beadId: 'work', title: 'Choose policy', kind: 'approval', subjectPin: { kind: 'pr', url: URL, revision: APPROVED } };
  assert.deepEqual(tile().marks.map(m => m.kind), ['person', 'review-stale']);
  for (const words of [tile().title, tile().ariaLabel]) assert.match(words, /Approval stale: approved at fedcba9; head now ec57ebb, re-review needed/);
  bead.status = 'deferred';
  assert.ok(tile().marks.some(m => m.kind === 'review-stale'));
});

test('the watchdog stays quiet while Hive follows a moved head and explains a failed follow-up', async t => {
  const { followKey, followPrefix } = await import('../server/approval-follow.js');
  const f = fixture(t, { headSha: MOVED });
  const key = followKey(f.doc().reviews.r, MOVED);
  const flag = () => collectWatchdog(f.rt, f.host, f.cell(), f.now).find(x => x.kind === 'stale_approval');
  f.rt.metadata.mutate(d => { d.reviews.r.follow = { key, state: 'checking', at: f.now - 1000 }; });
  assert.equal(flag(), undefined);
  f.rt.metadata.mutate(d => { d.reviews.r.follow.at = f.now - 16 * 60000; });
  assert.ok(flag(), 'a follow-up that never finishes is flagged');
  f.rt.metadata.mutate(d => { d.reviews.r.follow = { key, state: 'failed', error: 'No live claim holder or queen can request the review.', at: f.now }; });
  assert.match(flag().reason, /automatic re-review could not start \(No live claim holder/);
  f.rt.metadata.mutate(d => { d.reviews.r.follow = { key: followPrefix(d.reviews.r), state: 'baseline', at: f.now }; });
  assert.match(flag().reason, /predates automatic re-review/);
});

test('one builder session with a PR per cell flags only the cell whose PR moved', t => {
  const OTHER = 'https://github.com/example/desktop/pull/4885';
  const OTHER_HEAD = 'abcdef0' + '3'.repeat(33);
  const f = fixture(t, { headSha: APPROVED });
  const both = [{ cellId: 'cell', beadId: 'work', kind: 'binding' }, { cellId: 'cell', beadId: 'second', kind: 'binding' }];
  f.rt.snapshots.current.graph.beads.second = { id: 'second', parentId: 'root', status: 'in_progress', ownerSessionId: 'worker', updatedAt: f.now, evidence: [] };
  f.rt.metadata.mutate(d => {
    d.prLabels[URL].associations = both;
    d.prLabels[OTHER] = { url: OTHER, state: 'OPEN', headSha: OTHER_HEAD, stateCheckedAt: f.now, associations: both };
    d.reviews.r2 = { id: 'r2', cellId: 'cell', workBeadId: 'second', reviewerSessionId: 'reviewer2', state: 'approved', commit: OTHER_HEAD, verdict: { by: 'reviewer2', value: 'approved', at: f.now - 1000 }, createdAt: f.now - 5000 };
  });
  const flagged = () => collectWatchdog(f.rt, f.host, f.cell(), f.now).filter(x => x.kind === 'stale_approval').map(x => x.bead_id);
  assert.deepEqual(flagged(), []);
  assert.equal(reviewFields(f.rt, 'second').reviewState, 'approved');
  f.rt.metadata.mutate(d => Object.assign(d.prLabels[URL], { headSha: MOVED, previousHeads: [APPROVED] }));
  assert.deepEqual(flagged(), ['work']);
  assert.deepEqual(reviewFields(f.rt, 'work').reviewStale.prs.map(pr => pr.url), [URL]);
  assert.equal(reviewFields(f.rt, 'second').reviewState, 'approved');
});
