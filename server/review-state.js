export const OPEN_REVIEW_STATES = new Set(['requested', 'in_review']);

const SHA = /^[a-f0-9]{40}$/i;
const COMMIT = /^[a-f0-9]{7,40}$/i;
const stamp = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' ? Date.parse(value) || 0 : 0;

export function openReview(rt, beadId) {
  return Object.values(rt.metadata.read().reviews || {}).find((r) => r.workBeadId === beadId && OPEN_REVIEW_STATES.has(r.state));
}

const matches = (sha, commit) => typeof sha === 'string' && sha.toLowerCase().startsWith(commit);
const commitOf = round => typeof round?.commit === 'string' && COMMIT.test(round.commit) ? round.commit.toLowerCase() : null;
const seenAt = (pr, commit) => matches(pr.headSha, commit) || Boolean(pr.previousHeads?.some(head => matches(head, commit)));
const evidenceOnly = (pr, a) => a.kind === 'bead-evidence' || (!a.kind && pr.source === 'bead-evidence');

function linkedTo(pr, review) {
  return pr.associations?.some(a => a.beadId === review.workBeadId && (!review.cellId || !a.cellId || a.cellId === review.cellId))
    || (!pr.associations && pr.beadIds?.includes(review.workBeadId));
}

function ownedBy(pr, review) {
  return pr.associations
    ? pr.associations.some(a => a.beadId === review.workBeadId && (!review.cellId || !a.cellId || a.cellId === review.cellId) && !evidenceOnly(pr, a))
    : Boolean(pr.beadIds?.includes(review.workBeadId));
}

const linkedPrs = (doc, review) => Object.values(doc.prLabels || {}).filter(pr => pr?.url && linkedTo(pr, review));

const roundAt = round => stamp(round.verdict?.at) || stamp(round.review.requestedAt) || stamp(round.review.createdAt);

export function reviewRounds(doc, beadId) {
  return Object.values(doc.reviews || {}).filter(r => r.workBeadId === beadId).flatMap(review => [
    ...(review.history || []).filter(h => h.verdict).map(h => ({ review, round: h.round || 1, commit: h.commit, prUrl: h.prUrl, verdict: h.verdict, state: h.verdict.value })),
    ...(OPEN_REVIEW_STATES.has(review.state) || (review.verdict && review.state === review.verdict.value)
      ? [{ review, round: review.round || 1, commit: review.commit, prUrl: review.prUrl, verdict: review.verdict, state: review.state, current: true }] : []),
  ]).map((round, i) => [round, i]).sort(([a, i], [b, j]) => (roundAt(a) - roundAt(b)) || i - j).map(([round]) => round);
}

export function roundSubject(doc, round, linked = linkedPrs(doc, round.review)) {
  const commit = commitOf(round);
  const seen = commit ? linked.filter(pr => seenAt(pr, commit)) : [];
  if (round.prUrl && seen.some(pr => pr.url === round.prUrl)) return round.prUrl;
  if (seen.length === 1) return seen[0].url;
  if (round.prUrl) return round.prUrl;
  if (seen.length) return null;
  const owned = linked.filter(pr => ownedBy(pr, round.review));
  return owned.length === 1 ? owned[0].url : null;
}

export function inferPrUrl(doc, review, commit) {
  const c = commitOf({ commit });
  if (!c) return null;
  const seen = linkedPrs(doc, review).filter(pr => seenAt(pr, c));
  return seen.length === 1 ? seen[0].url : null;
}

export function linkedToBead(doc, beadId, url) {
  const pr = url && doc.prLabels?.[url];
  return Boolean(pr && (pr.associations ? pr.associations.some(a => a.beadId === beadId) : pr.beadIds?.includes(beadId)));
}

export function latestRoundFor(doc, beadId, url) {
  return reviewRounds(doc, beadId).filter(round => roundSubject(doc, round) === url).at(-1) || null;
}

export function approvedHead(doc, round) {
  const approved = commitOf(round);
  if (!approved) return null;
  if (SHA.test(approved)) return approved;
  const url = roundSubject(doc, round);
  const pr = url && doc.prLabels?.[url];
  return [pr?.headSha, ...(pr?.previousHeads || [])].find(head => SHA.test(head || '') && matches(head, approved))?.toLowerCase() || null;
}

function prState(pr, round) {
  const head = SHA.test(pr.headSha || '') ? pr.headSha.toLowerCase() : null;
  const out = { url: pr.url, head, state: round ? round.state : 'unreviewed', ...(round ? { review_id: round.review.id, round: round.round, ...(round.commit ? { commit: round.commit } : {}) } : {}) };
  const approved = commitOf(round);
  if (round?.state !== 'approved' || round.verdict?.value !== 'approved' || !approved || !head || matches(head, approved)) return out;
  const approvedAt = stamp(round.verdict.at);
  if (approvedAt && pr.stateCheckedAt && stamp(pr.stateCheckedAt) < approvedAt) return out;
  return { ...out, state: 'stale', approved, text: `approved at ${approved.slice(0, 7)}; head now ${head.slice(0, 7)}, re-review needed` };
}

export function prReviewStates(doc, beadId) {
  const rounds = reviewRounds(doc, beadId);
  const anchor = Object.values(doc.reviews || {}).filter(r => r.workBeadId === beadId).at(-1);
  if (!anchor) return [];
  const linked = linkedPrs(doc, anchor);
  const latest = new Map();
  for (const round of rounds) {
    const url = roundSubject(doc, round, round.review.cellId === anchor.cellId ? linked : undefined);
    if (url) latest.set(url, round);
  }
  return linked.filter(pr => pr.state === 'OPEN' && ownedBy(pr, anchor) && (latest.has(pr.url) || !reviewedElsewhere(doc, beadId, pr)))
    .map(pr => ({ ...prState(pr, latest.get(pr.url)), roundRef: latest.get(pr.url) || null }));
}

function reviewedElsewhere(doc, beadId, pr) {
  const others = new Set(Object.values(doc.reviews || {}).filter(r => r.workBeadId !== beadId && linkedTo(pr, r)).map(r => r.workBeadId));
  return [...others].some(other => {
    const rounds = reviewRounds(doc, other);
    const linked = rounds.length ? linkedPrs(doc, rounds[0].review) : [];
    return rounds.some(round => roundSubject(doc, round, round.review.cellId === rounds[0].review.cellId ? linked : undefined) === pr.url);
  });
}

export function staleApprovals(doc, beadId, states = prReviewStates(doc, beadId)) {
  const moved = states.filter(pr => pr.state === 'stale');
  if (!moved.length) return null;
  return { url: moved[0].url, approved: moved[0].approved, head: moved[0].head, text: moved[0].text, prs: moved.map(pr => ({ url: pr.url, approved: pr.approved, head: pr.head, text: pr.text, round: pr.roundRef })) };
}

export function currentReview(doc, beadId) {
  const records = Object.values(doc.reviews || {}).filter((r) => r.workBeadId === beadId);
  return records.find(r => OPEN_REVIEW_STATES.has(r.state)) || records.at(-1);
}

export const beadApprovalStale = staleApprovals;

const publicStale = stale => stale && { url: stale.url, approved: stale.approved, head: stale.head, text: stale.text, prs: stale.prs.map(({ round, ...pr }) => pr) };

export function reviewFields(rt, beadId) {
  const doc = rt.metadata.read();
  const review = currentReview(doc, beadId);
  if (!review) return {};
  const session = review.reviewerSessionId ? rt.host?.sessions?.get?.(review.reviewerSessionId) : null;
  const active = OPEN_REVIEW_STATES.has(review.state);
  const states = prReviewStates(doc, beadId);
  const prs = states.map(({ roundRef, ...pr }) => pr);
  const stale = publicStale(staleApprovals(doc, beadId, states));
  const pending = prs.filter(pr => pr.state !== 'approved');
  const state = active ? (!session || session.archived || session.status === 'exited' ? 'requested' : review.state)
    : stale ? 'stale'
      : review.state === 'approved' && pending.length ? (pending.some(pr => pr.state === 'changes_requested') ? 'changes_requested' : 'partly_approved')
        : review.state;
  return { review, reviewState: state, ...(stale ? { reviewStale: stale } : {}), ...(prs.length ? { reviewPrs: prs } : {}), reviewWorking: active && !session?.archived && session?.status === 'working' };
}
