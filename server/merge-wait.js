import { approvedHead, beadApprovalStale, currentReview, latestRoundFor, linkedToBead, prReviewStates, reviewRounds, roundSubject } from './review-state.js';
import { originTopic } from './conversation.js';
import { normalizeIssue } from './bead-model.js';
import { safeDeliver } from './sessions.js';

const DELIVERY_KINDS = new Set(['merge-wait', 'merge', 'merged', 'install-wait', 'install']);
const ASK_KINDS = new Set(['approval', 'decision']);
const stamp = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' ? Date.parse(value) || 0 : 0;
const PR_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/i;

export function pendingMergeWait(bead) {
  const latest = (bead?.evidence || []).filter(e => DELIVERY_KINDS.has(e?.kind)).at(-1);
  return latest?.kind === 'merge-wait' ? latest : null;
}

function prFor(doc, bead, evidence, round) {
  const url = evidence?.url?.replace(/\/+$/, '');
  if (url && PR_URL.test(url)) return url;
  const subject = round ? roundSubject(doc, round) : null;
  if (subject) return subject;
  const linked = Object.values(doc.prLabels || {}).filter(pr => pr?.url && pr.state !== 'MERGED' && pr.state !== 'CLOSED'
    && pr.associations?.some(a => a.beadId === bead.id && a.kind !== 'bead-evidence'));
  return linked.length === 1 ? linked[0].url : null;
}

export function mergeWaitSubject(doc, bead) {
  const evidence = pendingMergeWait(bead);
  if (!evidence) return null;
  const latest = reviewRounds(doc, bead.id).filter(r => r.state === 'approved').at(-1) || null;
  const url = prFor(doc, bead, evidence, latest);
  const round = url ? latestRoundFor(doc, bead.id, url) : null;
  const fallback = round || linkedToBead(doc, bead.id, url) ? null : currentReview(doc, bead.id);
  const decided = round || (fallback && reviewRounds(doc, bead.id).filter(r => r.review.id === fallback.id).at(-1)) || null;
  const approved = decided?.state === 'approved' && decided.verdict?.value === 'approved' ? decided : null;
  const record = url ? doc.prLabels?.[url] : null;
  const head = (approved && approvedHead(doc, approved)) || record?.headSha?.toLowerCase() || null;
  const stale = url && round ? prReviewStates(doc, bead.id).some(pr => pr.url === url && pr.state === 'stale') : Boolean(beadApprovalStale(doc, bead.id));
  return {
    evidence, review: approved, reviewState: decided?.state || fallback?.state || null, url, head,
    stale: Boolean(approved && stale),
    at: stamp(evidence.at), approvedAt: approved ? stamp(approved.verdict?.at || approved.review.updatedAt) : 0,
  };
}

export function humanMergeAsk(request, bead, url, head) {
  if (request?.state !== 'open' || request.audience !== 'human' || !ASK_KINDS.has(request.kind)) return false;
  const pin = request.subjectPin?.kind === 'pr' ? request.subjectPin : null;
  if (request.subjectPin && !pin) return false;
  if (pin) {
    const revision = pin.revision?.toLowerCase();
    if (url && pin.url !== url) return false;
    if (head && revision !== head.toLowerCase()) return false;
    if (request.subjectObservation?.revision && request.subjectObservation.revision.toLowerCase() !== revision) return false;
  }
  return request.beadId === bead.id || Boolean(url && pin?.url === url);
}

export function mergeWaitNotice(doc, cellId, bead, subject, from) {
  const topic = originTopic(doc, cellId, bead.id);
  const pr = subject.url ? `PR ${subject.url}` : 'the PR (no PR URL is recorded on the cell; check its evidence)';
  const at = subject.head ? ` at head ${subject.head}` : '';
  const where = topic ? ` Ask in topic ${topic.thread_id}.` : '';
  const head = `[Hive] Merge-wait handoff received on ${bead.id} (${bead.title || bead.id}) from ${from}.`;
  if (!subject.review) {
    return `${head} Its latest review is ${subject.reviewState || 'missing'}, not approved, so do not ask to merge yet: get an exact-head approval of ${pr} first.`;
  }
  if (subject.stale) {
    return `${head} The approval of ${subject.review.commit} is stale because ${pr} has moved, so do not ask to merge yet: request an exact-head re-review first.`;
  }
  return `${head} Handoff received: ask the human to merge ${pr}${at}. Claim the cell for delivery and raise hive_request_input with kind "approval", bead_id ${bead.id}${subject.url && subject.head ? ` and subject_pin {kind: "pr", url: "${subject.url}", revision: "${subject.head}"}` : ''}.${where} Record that you will do this in next_action if you cannot ask now.`;
}

export async function notifyMergeWaitHandoff(rt, host, actor, beadId) {
  const cell = actor?.cell && rt.metadata.cell(actor.cell.id);
  if (!cell?.queenSessionId || cell.queenSessionId === actor.sessionId) return null;
  const raw = await rt.beads.show(beadId);
  const bead = raw && normalizeIssue(raw);
  if (!bead || bead.status === 'closed' || bead.assignee) return null;
  const doc = rt.metadata.read();
  const subject = mergeWaitSubject(doc, bead);
  if (!subject) return null;
  const key = `${subject.evidence.at}|${subject.evidence.label}`;
  const at = Date.now();
  const claimed = rt.metadata.mutate(d => {
    const notices = (d.cells[cell.id].mergeWaitNotices ||= {});
    if (notices[beadId]?.key === key) return false;
    notices[beadId] = { key, state: 'sending', at };
    return true;
  });
  if (!claimed) return null;
  let result;
  try {
    result = await safeDeliver(host, cell.queenSessionId, mergeWaitNotice(doc, cell.id, bead, subject, actor.sessionId), rt);
  } catch (err) {
    result = { state: 'failed', error: err.message };
  }
  rt.metadata.mutate(d => {
    const notice = d.cells[cell.id]?.mergeWaitNotices?.[beadId];
    if (notice?.at === at) Object.assign(notice, result || {});
  });
  return result;
}
