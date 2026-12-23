import path from 'node:path';
import { approvedHead, latestRoundFor, openReview, staleApprovals as staleRounds } from './review-state.js';
import { compareRebase } from './range-diff.js';
import { notifyQueen, requestReview, retainedReviewer } from './reviews.js';
import { resolveCaller } from './access.js';
import { HiveError, journaled, withLock } from './ops.js';
import { normalizeIssue } from './bead-model.js';
import { safeDeliver } from './sessions.js';
import { isCurrent } from './lifetime.js';

const ACTOR = 'hive:range-diff';
const short = sha => String(sha || '').slice(0, 7);

export function followPrefix(round) {
  return `${round.review?.id || round.id}:${round.round || 1}:${round.commit.toLowerCase()}`;
}

export function followKey(review, head) {
  return `${followPrefix(review)}:${head}`;
}

export function savedFollow(round, head) {
  const saved = (round?.review || round)?.follow;
  if (!saved || typeof round.commit !== 'string') return null;
  return saved.key === followKey(round, head) || (saved.state === 'baseline' && saved.key === followPrefix(round)) ? saved : null;
}

function staleApprovals(rt) {
  const doc = rt.metadata.read();
  const beads = rt.snapshots?.graph?.beads || {};
  const found = [];
  for (const beadId of new Set(Object.values(doc.reviews || {}).map(r => r.workBeadId))) {
    const stale = staleRounds(doc, beadId);
    if (stale?.prs.length !== 1 || openReview(rt, beadId)) continue;
    const { round, ...pr } = stale.prs[0];
    const cell = doc.cells?.[round.review.cellId];
    if (!cell?.enabled || cell.snapshot || !beads[beadId] || beads[beadId].status === 'closed') continue;
    found.push({ review: round.review, round, cell, bead: beads[beadId], pr, key: followKey(round, pr.head) });
  }
  return found;
}

function setFollow(rt, reviewId, key, patch) {
  return rt.metadata.mutate(d => {
    const r = d.reviews[reviewId];
    if (!r || (r.follow?.key && r.follow.key !== key && patch.state !== 'checking')) return false;
    r.follow = { ...(r.follow?.key === key ? r.follow : {}), key, ...patch, at: Date.now() };
    return true;
  });
}

function current(rt, item) {
  const doc = rt.metadata.read();
  const review = doc.reviews[item.review.id];
  const pr = doc.prLabels?.[item.pr.url];
  const round = latestRoundFor(doc, item.bead.id, item.pr.url);
  return review?.follow?.key === item.key && round?.review.id === review.id && round.round === item.round.round && round.commit === item.round.commit
    && round.state === 'approved' && !openReview(rt, review.workBeadId) && pr?.state === 'OPEN' && pr.headSha?.toLowerCase() === item.pr.head && round;
}

function holderOf(bead) {
  const assignee = bead.assignee || (bead.ownerSessionId ? `aw:${bead.ownerSessionId}` : '');
  return assignee.startsWith('aw:') ? assignee.slice(3) : null;
}

function actorFor(rt, host, item) {
  for (const sid of [holderOf(item.bead), item.cell.queenSessionId]) {
    const session = sid && host.sessions?.get?.(sid);
    if (!session || session.archived || session.status === 'exited') continue;
    try { return resolveCaller(rt, host, sid, item.cell.id); } catch {}
  }
  return null;
}

async function tell(rt, host, item, actor, body, type = 'action') {
  const holder = holderOf(item.bead);
  if (holder && holder !== actor?.sessionId) await safeDeliver(host, holder, body, rt, { type });
  if (item.cell.queenSessionId === actor?.sessionId || holder === item.cell.queenSessionId) await safeDeliver(host, item.cell.queenSessionId, body, rt, { type });
  else await notifyQueen(rt, host, item.cell, actor, body, { type });
}

async function carry(rt, host, item, from, result) {
  return withLock(`review:${item.bead.id}`, async () => {
    const approval = current(rt, item);
    if (!approval) throw new HiveError('The approval or PR head changed while Hive compared them.', 'conflict');
    const review = approval.review;
    const to = item.pr.head;
    const round = (review.round || 1) + 1;
    const summary = `Pure rebase of ${item.pr.url} onto ${result.baseRef}: approval of ${short(from)} carried forward to ${short(to)}. git range-diff paired ${result.commits} commit${result.commits === 1 ? '' : 's'}, all identical.`;
    const receipt = { label: `Review ${review.id} round ${round}: approved (pure rebase carried forward)`, kind: 'review', url: item.pr.url, detail: `${summary}\nOld head ${from}\nNew head ${to}\nBase ${result.baseRef} at ${result.baseSha}\n\n${result.output}`.slice(0, 2000), by: ACTOR, at: new Date().toISOString() };
    await withLock(`bead:${item.bead.id}`, () => journaled(rt, { kind: 'review-carry', cellId: item.cell.id, actor: ACTOR, summary: `Carry approval of ${item.bead.id} across a pure rebase`, beadIds: [item.bead.id], intent: { reviewId: review.id, from, to, round } }, async (opId, phase) => {
      const fresh = await rt.beads.show(item.bead.id);
      if (!fresh || fresh.status === 'closed') throw new HiveError('Reviewed work is missing or closed.', 'conflict');
      const evidence = [...normalizeIssue(fresh).evidence, receipt];
      if (evidence.length > 50) throw new HiveError('The cell has no room for the carry receipt; remove old evidence.', 'refused');
      phase.attempted = true;
      await rt.beads.update(item.bead.id, { evidence }, ACTOR);
      phase.applied = true;
      rt.metadata.mutate(d => {
        const r = d.reviews[review.id];
        const { verdict, verdictOpId, delivery, completedAt, summary: previous } = r;
        r.history = [...(r.history || []), { round: r.round || 1, commit: r.commit, ...(r.prUrl ? { prUrl: r.prUrl } : {}), verdict, verdictOpId, delivery, completedAt, summary: previous }];
        delete r.delivery;
        Object.assign(r, {
          round, commit: to, prUrl: item.pr.url, state: 'approved', summary, verdictOpId: opId, completedAt: Date.now(), updatedAt: Date.now(),
          verdict: { by: ACTOR, value: 'approved', summary, at: Date.now(), carriedFrom: { round: approval.round, commit: from, by: approval.verdict?.by || null } },
          carry: { from, to, prUrl: item.pr.url, baseRef: result.baseRef, baseSha: result.baseSha, commits: result.commits, rangeDiff: result.output.slice(0, 4000), at: Date.now() },
          follow: { ...r.follow, state: 'carried', at: Date.now() },
        });
      });
      return { journal: { reviewId: review.id, commit: to } };
    }));
    await rt.snapshots?.refresh?.(); rt.changed?.();
    return summary;
  });
}

async function reopen(rt, host, item, reason) {
  if (!current(rt, item)) return setFollow(rt, item.review.id, item.key, { state: 'superseded' });
  if (!setFollow(rt, item.review.id, item.key, { state: 'reopening', reason, owner: rt.metadata.epoch })) return;
  const actor = actorFor(rt, host, item);
  const review = rt.metadata.read().reviews[item.review.id];
  try {
    if (!actor) throw new HiveError('No live claim holder or queen can request the review.', 'refused');
    const retained = review.reviewerSessionId && retainedReviewer(rt, host, review, review.reviewerSessionId) ? review.reviewerSessionId : null;
    const intent = `Automatic re-review: the approved head ${short(item.round.commit)} of ${item.pr.url} changed to ${short(item.pr.head)}, and ${reason} Review the exact head ${item.pr.head}.`;
    const out = await requestReview(rt, host, actor, { bead_id: item.bead.id, intent, commit: item.pr.head, pr_url: item.pr.url, ...(retained ? { reviewer_session_id: retained } : {}) });
    const warning = out.delivery && out.delivery.state !== 'delivered' ? ` Reviewer mail ${out.delivery.state}: ${out.delivery.error}. Confirm the reviewer received the request before waiting for its verdict.` : '';
    setFollow(rt, item.review.id, item.key, { state: 'reopened', reviewId: out.review_id, reviewerSessionId: out.session_id || null, retained: Boolean(retained) });
    await tell(rt, host, item, actor, `[Hive] ${item.bead.id}: approved head ${short(item.round.commit)} of ${item.pr.url} changed to ${short(item.pr.head)} and ${reason} Hive ${retained ? `reopened review round ${out.round} with retained reviewer ${retained}` : `launched reviewer ${out.session_id}`} for ${item.pr.head}. The builder keeps the claim.${warning}`, warning ? 'action' : 'info');
  } catch (err) {
    if (openReview(rt, item.bead.id)) return setFollow(rt, item.review.id, item.key, { state: 'superseded', error: String(err?.message || err).slice(0, 500) });
    setFollow(rt, item.review.id, item.key, { state: 'failed', error: String(err?.message || err).slice(0, 500) });
    await tell(rt, host, item, actor, `[Hive] ${item.bead.id}: approved head ${short(item.round.commit)} of ${item.pr.url} changed to ${short(item.pr.head)} and ${reason} Hive could not start the re-review: ${err.message} Request an exact-head re-review.`).catch(() => {});
  }
}

async function follow(rt, host, item, compare) {
  const doc = rt.metadata.read();
  const from = approvedHead(doc, item.round);
  let result;
  try {
    if (!from) throw new Error('the full approved commit SHA was never observed');
    result = await compare({ cacheRoot: path.join(rt.paths?.root || '.', 'git'), prUrl: item.pr.url, oldHead: from, newHead: item.pr.head });
  } catch (err) {
    if (err?.code === 'moved') return setFollow(rt, item.review.id, item.key, { state: 'superseded', error: err.message });
    return reopen(rt, host, item, `Hive could not compare them (${String(err?.message || err).replace(/\s+/g, ' ').slice(0, 300)}), so it counts as a content change.`);
  }
  if (!result.pure) return reopen(rt, host, item, result.merges ? `${result.output}` : `git range-diff against ${result.baseRef} shows changed, added or removed commits.`);
  let summary;
  try { summary = await carry(rt, host, item, from, result); }
  catch (err) {
    if (err.code === 'conflict') return setFollow(rt, item.review.id, item.key, { state: 'superseded', error: err.message });
    if (['uncertain', 'partial'].includes(err.code)) {
      setFollow(rt, item.review.id, item.key, { state: 'failed', error: String(err.message).slice(0, 500) });
      return tell(rt, host, item, null, `[Hive] ${item.bead.id}: Hive found a pure rebase of ${item.pr.url} but could not confirm the carry receipt: ${err.message}`);
    }
    return reopen(rt, host, item, `Hive found a pure rebase but could not record the carry receipt (${err.message}).`);
  }
  return tell(rt, host, item, null, `[Hive] ${item.bead.id}: ${summary} No re-review needed.`, 'info');
}

export function createApprovalFollow({ runtime: rt, host, compare = compareRebase, now = Date.now }) {
  const inflight = new Map();
  let stopped = false;
  const active = () => !stopped && isCurrent(rt, host) && !rt.metadata.error && rt.beads?.status?.state === 'ready'
    && rt.snapshots?.current?.loadedAt && !rt.snapshots.current.error && rt.snapshots.hierarchyCurrent !== false;
  function run() {
    if (!rt.metadata.read().approvalFollow?.since) {
      rt.metadata.mutate(d => {
        for (const beadId of new Set(Object.values(d.reviews || {}).map(r => r.workBeadId))) {
          for (const { round } of staleRounds(d, beadId)?.prs || []) round.review.follow ||= { key: followPrefix(round), state: 'baseline', at: now() };
        }
        d.approvalFollow = { ...d.approvalFollow, since: now() };
      });
      return;
    }
    for (const item of staleApprovals(rt)) {
      const saved = savedFollow(item.round, item.pr.head);
      if (inflight.has(item.key) || (saved && (!['checking', 'reopening'].includes(saved.state) || saved.owner === rt.metadata.epoch))) continue;
      const resume = saved?.state === 'reopening';
      if (!setFollow(rt, item.review.id, item.key, resume ? { state: 'checking', owner: rt.metadata.epoch } : { state: 'checking', prUrl: item.pr.url, to: item.pr.head, owner: rt.metadata.epoch })) continue;
      inflight.set(item.key, (resume ? reopen(rt, host, item, saved.reason || 'an interrupted re-review is being resumed.') : follow(rt, host, item, compare))
        .catch(err => rt.log?.(`hive: approval follow-up for ${item.bead.id} failed: ${err.message}`))
        .finally(() => inflight.delete(item.key)));
    }
  }
  return {
    run() {
      try { if (active()) run(); } catch (err) { rt.log?.(`hive: approval follow-up failed: ${err.message}`); }
      return Promise.all([...inflight.values()]).then(() => {});
    },
    stop() { stopped = true; },
  };
}
