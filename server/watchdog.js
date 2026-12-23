import { eligibleWorkCell } from './admission.js';
import { workReservations, sessionActivity, trackedHelperBinding } from './work-activity.js';
import { ciWaitAttention, ciWaitSuppresses, reconcileCiWaits } from './ci-waits.js';
import { monitoringProblem } from './monitoring.js';
import { explicitResume, linksResolved, resolveLinkWaits, structuredWait, waitStatus, STRUCTURED_WAIT_HELP } from './link-waits.js';

export const PARKED_WORK_HELP = 'If the human parked it ("not yet", "later", "follow-up"), do not leave it open: set status "deferred" with resume_review_at or resume_after_bead using hive_update_bead, or add an open prerequisite with hive_link_beads (type "blocks"). If it is only an idea nobody plans to start, set status "proposed". Ready work counts toward "Queen not responding".';
import { pickupState, defaultPickupProblem, idleReadyProblem, idleReadyAvailable } from './pickup.js';
import { prRepository } from './pr-labels.js';
import { availableSessionHref } from './session-links.js';
import { awaitingQueen } from './conversation.js';
import { OPEN_REVIEW_STATES, beadApprovalStale } from './review-state.js';
import { savedFollow } from './approval-follow.js';
import { safeDeliver } from './sessions.js';
import { syncHandoverLinks } from './handover-links.js';
import { nudgeIdleQueens } from './idle-nudge.js';
import { isCurrent } from './lifetime.js';
import { HiveError, refuseSnapshot } from './ops.js';
import { liveClaimant, sleepingReason, reconcileInactiveBindings, startingSession } from './tracking.js';
import { GROUP_KINDS, descendantIds } from './bead-model.js';
import { orphanIds } from './clusters.js';
import { humanWaitText } from './human-wait.js';
import { observedWorkerActivityIndex, workerActivityIndex, workerLastActivity, saveWorkerActivity } from './worker-activity.js';
import { closeoutAttention, syncCloseouts } from './closeouts.js';
import { DRIFT_KINDS, driftFlags, markDriftNotice, syncThreadDrift } from './thread-drift.js';
import { humanMergeAsk, mergeWaitSubject } from './merge-wait.js';
import { deliverMergeNotices, mergeNoticeFlags } from './merge-notices.js';
import { stillUnread, unreadMailCandidates, unreadMailReason, wakeable, wakeReceipt, wakeText } from './unread-mail.js';

export const WATCHDOG_DEFAULTS = Object.freeze({ workerMinutes: 30, idleMinutes: 30, reviewMinutes: 60, messageMinutes: 30, queenResponseMinutes: 30, waitHours: 24, deferredDays: 7, untrackedMinutes: 30, waitGraceMinutes: 30, humanWaitMinutes: 10, mergeWaitMinutes: 10, unreadMailMinutes: 10, pickupHeldMinutes: 5, idleReadyMinutes: 15, escalateMinutes: 30 });
const DAY_MS = 86400000;
const FOLLOW_GRACE_MS = 15 * 60000;
const stamp = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' ? Date.parse(value) || 0 : 0;
export const watchdogSettings = cell => {
  const saved = cell?.watchdogSettings || {};
  return Object.fromEntries(Object.entries(WATCHDOG_DEFAULTS).map(([key, fallback]) => {
    const value = key === 'idleMinutes' && !Object.hasOwn(saved, key) ? saved.workerMinutes : saved[key];
    return [key, Number.isFinite(value) && value > 0 ? value : fallback];
  }));
};

const QUEEN_ASKED = [
  /\b(?:queen|coordinator)\s+(?:should|must|to|please|needs? to|can now)\s+(?:reconcile\/)?(?:close|reconcile|finish)\b/i,
  /\bplease\s+(?:close|reconcile)\b(?!\s+(?:the|a|an|any|out|off)\b)/i,
  /\b(?:ready|safe) to close\b/i,
];
const WORK_DONE = [
  /\b(?:work|implementation|task|bead|everything)\s+(?:is|are)\s+(?:now\s+)?(?:done|complete|completed|finished)\b/i,
  /\bacceptance(?:\s+criteria)?\s+(?:is\s+|are\s+)?(?:all\s+)?(?:met|satisfied)\b/i,
];
const HEDGED = /\b(?:not|never|until|once|after|except|yet|unless|whether|if|will|would|when|before)\b|n't/i;
const clauses = value => typeof value === 'string' ? value.split(/[.!?;\n]+/).filter(clause => clause && !HEDGED.test(clause)) : [];
const recordsCompletion = (bead, patterns) => {
  const latest = Array.isArray(bead.evidence) ? bead.evidence.at(-1) : null;
  return [bead.summary, bead.nextAction, latest?.label, latest?.detail].some(value => clauses(value).some(clause => patterns.some(pattern => pattern.test(clause))));
};
const ISO_TIME = /\b(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})(?![\w:.])/g;
const CLOCK_TIME = /(?<![\w:.-])([01]?\d|2[0-3]):([0-5]\d)\s?(?:Z|UTC)(?!\w)(?!\s+(?:on\s+)?(?:\d{1,2}\s+[A-Za-z]{3}|[A-Za-z]{3,9}\s+\d{1,2}\b|\d{4}-\d{2}-\d{2}))/g;
const DEADLINE_CUE = /\b(?:by|until|till|at|after|before|deadline|due|eta|retry|resets?|expected|around|check|recheck|review|wait(?:ing)?)\b[^.;,\n]{0,24}$/i;
const cued = (text, index) => DEADLINE_CUE.test(text.slice(Math.max(0, index - 40), index));
export function waitDeadline(text, anchor) {
  if (typeof text !== 'string' || !text) return 0;
  const times = [];
  for (const m of text.matchAll(ISO_TIME)) {
    const at = Date.parse(m[0].replace(' ', 'T'));
    if (Number.isFinite(at) && (!anchor || at > anchor) && cued(text, m.index)) times.push(at);
  }
  if (anchor) for (const m of text.replace(ISO_TIME, match => ' '.repeat(match.length)).matchAll(CLOCK_TIME)) {
    if (!cued(text, m.index)) continue;
    const day = new Date(anchor);
    let at = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), +m[1], +m[2]);
    if (at < anchor) at += DAY_MS;
    times.push(at);
  }
  return times.length ? Math.max(...times) : 0;
}
const staleWaitState = bead => JSON.stringify([bead.status, bead.waitingFor || '', bead.resume?.afterBead || '', bead.resume?.reviewAt || '']);
const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;

export function setWatchdogSettings(rt, { cellId, settings }) {
  const cell = rt.metadata.cell(cellId);
  if (!cell) throw new HiveError('Unknown hive.');
  refuseSnapshot(cell);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) || !Object.keys(settings).length
    || Object.entries(settings).some(([key, value]) => !Object.hasOwn(WATCHDOG_DEFAULTS, key) || !Number.isFinite(value) || value <= 0 || value > 525600)) {
    throw new HiveError('Work monitoring thresholds must be positive numbers up to 525600, using workerMinutes, idleMinutes, reviewMinutes, messageMinutes, queenResponseMinutes, waitHours, deferredDays, untrackedMinutes, waitGraceMinutes, humanWaitMinutes, mergeWaitMinutes, unreadMailMinutes, pickupHeldMinutes, idleReadyMinutes and escalateMinutes.');
  }
  rt.metadata.mutate(d => { d.cells[cellId].watchdogSettings = { ...watchdogSettings(cell), ...settings }; });
  return { cellId, settings: watchdogSettings(rt.metadata.cell(cellId)) };
}

function watchdogIndex(rt, host = rt.host) {
  const doc = rt.metadata.read();
  const children = new Map(), reviews = new Map(), requesters = new Map(), asked = new Map(), humanAsks = new Map();
  for (const bead of Object.values(rt.snapshots.graph.beads)) {
    if (!children.has(bead.parentId)) children.set(bead.parentId, []);
    children.get(bead.parentId).push(bead.id);
  }
  for (const review of Object.values(doc.reviews || {})) {
    if (!reviews.has(review.cellId)) reviews.set(review.cellId, []);
    reviews.get(review.cellId).push(review);
  }
  for (const request of Object.values(doc.requests || {})) if (request.state === 'open') {
    if (!requesters.has(request.cellId)) requesters.set(request.cellId, new Set());
    requesters.get(request.cellId).add(request.requesterSessionId);
    if (request.beadId) {
      if (!asked.has(request.cellId)) asked.set(request.cellId, new Set());
      asked.get(request.cellId).add(request.beadId);
    }
    if (request.audience === 'human') {
      if (!humanAsks.has(request.cellId)) humanAsks.set(request.cellId, []);
      humanAsks.get(request.cellId).push(request);
    }
  }
  const blockers = new Map();
  for (const edge of rt.snapshots.graph.edges || []) {
    const prerequisite = rt.snapshots.graph.beads[edge.prerequisite];
    if (edge.blocking && prerequisite && prerequisite.status !== 'closed') blockers.set(edge.dependent, true);
  }
  const observedActivity = observedWorkerActivityIndex(rt, host);
  return { children, reviews, requesters, blockers, asked, humanAsks, observedActivity, activity: workerActivityIndex(rt, host, observedActivity) };
}

export function collectWatchdog(rt, host, cell, now = Date.now(), index = watchdogIndex(rt, host)) {
  if (!cell?.enabled || cell.snapshot) return [];
  const doc = rt.metadata.read();
  const beads = rt.snapshots.graph.beads;
  const ids = new Set();
  const pending = cell.rootBeadId && beads[cell.rootBeadId] ? [cell.rootBeadId] : [];
  while (pending.length) {
    const id = pending.pop();
    if (ids.has(id)) continue;
    ids.add(id);
    pending.push(...(index.children.get(id) || []));
  }
  const open = [...ids].map(id => beads[id]).filter(b => b.status !== 'closed');
  const settings = watchdogSettings(cell);
  const reviews = index.reviews.get(cell.id) || [];
  const histories = new Map();
  for (const review of reviews) {
    if (!histories.has(review.workBeadId)) histories.set(review.workBeadId, []);
    histories.get(review.workBeadId).push(review);
  }
  const flags = [];
  const add = (kind, subject, state, since, reason, fields) => {
    const id = JSON.stringify([kind, subject, state]);
    since = (kind === 'ci_wait_unavailable' ? cell.watchdogFlags?.[id]?.episodeAt : cell.watchdogFlags?.[id]?.since) ?? since;
    flags.push({ id, kind, ...fields, ...(fields?.session_id ? { session_link: availableSessionHref(host, fields.session_id) } : {}), reason, since, age_ms: Math.max(0, now - since) });
  };
  for (const flag of ciWaitAttention(rt, cell, now)) {
    add(flag.kind, flag.bead_id, flag.wait_id, flag.since, flag.reason, { bead_id: flag.bead_id, session_id: flag.session_id, wait_id: flag.wait_id });
  }
  const monitoring = monitoringProblem(rt);
  if (monitoring) {
    add('monitoring_unavailable', cell.id, 'unavailable', now, `${monitoring} Restore Beads access so CI waits and timed reminders can resume.`, {});
    return flags;
  }
  const migrations = Object.entries(cell.blockedMigrations || {}).filter(([, migration]) => !migration.notice).sort(([a], [b]) => a.localeCompare(b));
  if (migrations.length) {
    const ids = migrations.map(([id]) => id);
    add('blocked_status_migrated', cell.id, migrations.map(([id, migration]) => [id, migration.at]), Math.min(...migrations.map(([, migration]) => migration.at)),
      `Migrated blocked cells to open: ${ids.map(id => `${id} (${beads[id]?.title || id})`).join(', ')}. Links and waiting annotations were preserved. Waiting now comes from open blocks prerequisites.`, { migrated_bead_ids: ids });
  }
  const orphans = orphanIds(beads, cell.rootBeadId);
  if (orphans.length) {
    const shown = orphans.slice(0, 50);
    add('orphan_cell', cell.id, 'present', now,
      `${orphans.length} cell(s) sit outside every cluster: ${shown.map(id => `${id} (${beads[id]?.title || id}${beads[id]?.status === 'closed' ? ', closed' : ''})`).join(', ')}${orphans.length > shown.length ? ', …' : ''}. File each under the cluster that shares its outcome with hive_update_bead(parent_id), creating a cluster where none fits. Filing closed cells under a closed cluster does not reopen it. Open work can start automatically once filed under a cluster that includes existing unmarked work; hold it with hive_set_pickup first if it is not ready.`,
      { bead_ids: orphans });
  }
  const idleAvailable = open.some(bead => idleReadyCandidate(bead, cell)) && idleReadyAvailable(rt, host, cell);
  for (const bead of open) {
    if (bead.status === 'proposed') continue;
    const idleProblem = idleReadyProblem(rt, host, cell, bead, rt.snapshots.graph, now, idleAvailable);
    const idleAnchor = cell.idleReadyAnchors?.[bead.id];
    if (idleProblem && idleAnchor && now - idleAnchor.at >= settings.idleReadyMinutes * 60000) {
      add('idle_ready_work', bead.id, idleAnchor.at, idleAnchor.at,
        `Ready work ${bead.title || bead.id} cannot start despite free capacity: ${idleProblem}. ${PARKED_WORK_HELP}`, { bead_id: bead.id });
    }
    const pickupProblem = defaultPickupProblem(rt, host, cell, bead, rt.snapshots.graph, index.asked.get(cell.id) || new Set(), now);
    if (pickupProblem) add('pickup_unavailable', bead.id, pickupProblem, now, `Free work capacity cannot start scoped work: ${pickupProblem}`, { bead_id: bead.id });
    if (bead.pickup?.armed) {
      const state = pickupState(rt, host, cell, bead, rt.snapshots.graph, { now });
      const anchor = cell.pickupHoldAnchors?.[bead.id];
      if (state.state === 'queued' && state.reconciliation_reasons.length && anchor?.token === bead.pickup.armToken && now - anchor.at >= settings.pickupHeldMinutes * 60000) {
        add('pickup_held', bead.id, bead.pickup.armToken, anchor.at,
          `Automatic pickup is held: ${state.reasons.join('; ')}. Reconcile the holds or disarm the mark.`,
          { bead_id: bead.id, reasons: state.reasons, session_ids: state.blocking_session_ids });
      }
    }
    const updated = stamp(bead.updatedAt);
    if (waitStatus(bead.status) && !structuredWait(rt.snapshots.graph, bead) && !linksResolved(rt.snapshots.graph, bead.id)) {
      add('unstructured_wait', bead.id, bead.status, updated || now, `Legacy wait has no structured condition. ${STRUCTURED_WAIT_HELP}`, { bead_id: bead.id, session_id: bead.ownerSessionId || null });
    }
    const resolution = cell.linkWaits?.[bead.id]?.resolution;
    if (resolution && !resolution.notice && !waitStatus(bead.status) && !explicitResume(bead) && linksResolved(rt.snapshots.graph, bead.id)) {
      add('prerequisites_resolved', bead.id, resolution.id, resolution.at, 'All blocking prerequisites have closed; work is ready to continue.', { bead_id: bead.id, session_id: bead.ownerSessionId || null, resolution_id: resolution.id });
    }

    const staleState = staleWaitState(bead);
    const staleAnchor = cell.staleWaitAnchors?.[bead.id];
    const staleSince = staleAnchor?.state === staleState ? staleAnchor.at : updated;
    if ((index.blockers.get(bead.id) || bead.waitingFor) && staleSince && now - staleSince >= settings.waitHours * 3600000) {
      add('stale_wait', bead.id, [staleSince, staleState], staleSince, 'Waiting work is stale. Recheck the wait; if it remains unresolved, consider deferring with a review date.', { bead_id: bead.id, session_id: bead.ownerSessionId || null });
    }
    if (explicitResume(bead) || bead.status === 'deferred') {
      const resume = bead.resume || {};
      const reviewAt = stamp(resume.reviewAt);
      const prerequisite = resume.afterBead ? beads[resume.afterBead] : null;
      if (reviewAt && now >= reviewAt) {
        add('deferred_due', bead.id, ['review', reviewAt], reviewAt, `Waiting cell's review date has passed.`, { bead_id: bead.id, session_id: bead.ownerSessionId || null });
      } else if (resume.afterBead && (!prerequisite || prerequisite.status === 'closed')) {
        const since = prerequisite ? stamp(prerequisite.closedAt) || stamp(prerequisite.updatedAt) || now : now;
        add('deferred_due', bead.id, ['prerequisite', resume.afterBead], since, `Waiting cell's prerequisite ${resume.afterBead} has closed.`, { bead_id: bead.id, session_id: bead.ownerSessionId || null });
      } else if (!reviewAt && !resume.afterBead && updated && now - updated >= settings.deferredDays * DAY_MS) {
        add('deferred_due', bead.id, ['age', updated], updated, `Deferred cell has not been reviewed for ${plural(settings.deferredDays, 'day')}.`, { bead_id: bead.id, session_id: bead.ownerSessionId || null });
      }
    }
    const sid = bead.ownerSessionId;
    const session = sid && host?.sessions?.get?.(sid);
    const recorded = cell.waitAnchors?.[bead.id];
    const deadline = bead.waitingFor ? waitDeadline(bead.waitingFor, recorded?.text === bead.waitingFor ? recorded.at : updated) : 0;
    if (deadline && now - deadline >= settings.waitGraceMinutes * 60000) {
      add('overdue_wait', bead.id, [deadline, bead.waitingFor], deadline, `Recorded wait names a time that has passed: ${bead.waitingFor.slice(0, 120)}`, { bead_id: bead.id, session_id: sid || null });
    }
    const ciWait = doc.ciWaits?.[bead.id];
    const proseAnchor = recorded && recorded.text === bead.waitingFor ? recorded.at : updated;
    const proseGrace = bead.waitingFor && !(ciWait && !ciWait.acknowledgedAt) && proseAnchor && now - proseAnchor < settings.waitGraceMinutes * 60000;
    const waiting = Boolean(proseGrace || ciWaitSuppresses(rt, host, bead, now) || structuredWait(rt.snapshots.graph, bead));
    const claimed = liveClaimant(host, sid);
    const history = histories.get(bead.id) || [];
    const reviewOpen = history.some(r => OPEN_REVIEW_STATES.has(r.state));
    if (!claimed && !GROUP_KINDS.has(bead.kind) && updated) {
      const exitedClaim = session && ['exited', 'error', 'errored'].includes(session.status) && !session.archived;
      const finished = !waiting && !index.blockers.get(bead.id)
        && recordsCompletion(bead, sid ? [...QUEEN_ASKED, ...WORK_DONE] : QUEEN_ASKED);
      if (finished && !reviewOpen && now - updated >= settings.untrackedMinutes * 60000) {
        add('finished_open', bead.id, [updated, bead.status], updated, 'No worker holds this cell and its record says the work is finished or asks the queen to close it.', { bead_id: bead.id, session_id: sid || null });
      } else if (bead.status === 'in_progress' && !exitedClaim && !reviewOpen && now - updated >= settings.untrackedMinutes * 60000
        && !index.blockers.get(bead.id)) {
        add('untracked_work', bead.id, [updated, sid || ''], updated, 'In-progress work has no live claimant.', { bead_id: bead.id, session_id: sid || null });
      }
    }
    const humanWait = humanWaitText(bead);
    if (humanWait && updated && now - updated >= settings.humanWaitMinutes * 60000 && !index.asked.get(cell.id)?.has(bead.id)) {
      add('human_wait_unasked', bead.id, [updated, bead.status, humanWait], updated, `Cell waits on the human but no hive_request_input is open for it: ${humanWait}`, { bead_id: bead.id, session_id: bead.ownerSessionId || null });
    }
    const mergeWait = bead.status !== 'deferred' ? mergeWaitSubject(doc, bead) : null;
    if (mergeWait?.review && !mergeWait.stale && !(index.humanAsks.get(cell.id) || []).some(r => humanMergeAsk(r, bead, mergeWait.url, mergeWait.head))) {
      const since = Math.max(mergeWait.at, mergeWait.approvedAt) || updated;
      if (since && now - since >= settings.mergeWaitMinutes * 60000) {
        const pr = mergeWait.url ? `PR ${mergeWait.url}` : 'Its PR';
        add('merge_wait_unasked', bead.id, [mergeWait.review.commit, mergeWait.at], since,
          `${pr}${mergeWait.head ? ` at head ${mergeWait.head}` : ''} is approved and was handed off at merge-wait, but no merge request to the human is open for it. Claim the cell for delivery and ask the human to merge it with hive_request_input (kind "approval", bead_id ${bead.id}), or defer the cell if the human said to hold.`,
          { bead_id: bead.id, session_id: bead.ownerSessionId || null, pr_url: mergeWait.url, head_sha: mergeWait.head });
      }
    }
    if (!session) continue;
    const activity = workerLastActivity(session, bead, index.activity);
    const requestOpen = index.asked.get(cell.id)?.has(bead.id) || index.requesters.get(cell.id)?.has(sid);
    const handedOff = reviewOpen || requestOpen
      || recordsCompletion(bead, [...QUEEN_ASKED, ...WORK_DONE]);
    const turn = session.lastTurn;
    if (bead.status === 'in_progress' && !session.archived && !session.hasBackgroundShell && !handedOff
      && !waiting && !index.blockers.get(bead.id) && ['aborted', 'error'].includes(turn?.outcome)
      && Number.isFinite(turn.at) && turn.at > 0 && turn.at <= now
      && Math.max(updated, index.observedActivity.get(sid) || 0) <= turn.at) {
      const reason = turn.outcome === 'aborted' ? 'Claimed worker’s last turn was aborted.'
        : `Claimed worker’s last turn ended with an error${turn.errorKind ? ` (${turn.errorKind})` : ''}.`;
      add(turn.outcome === 'aborted' ? 'aborted_turn' : 'errored_turn', bead.id, [sid, turn.at, turn.errorKind || ''], turn.at,
        reason, { bead_id: bead.id, session_id: sid });
      continue;
    }
    if (['exited', 'error', 'errored'].includes(session.status)) {
      add('stalled_worker', bead.id, [sid, session.status], activity || now, `Claimed worker ${session.status}.`, { bead_id: bead.id, session_id: sid });
      continue;
    }
    if (bead.status === 'in_progress' && !session.archived && !handedOff && !waiting && !index.blockers.get(bead.id)
      && ['api-error', 'api-error-blocking'].includes(session.waitingReason) && session.status !== 'working') {
      add('stalled_worker', bead.id, [sid, 'api-error'], activity || now, 'Claimed worker ended its turn with an API error.', { bead_id: bead.id, session_id: sid });
      continue;
    }
    const sleeping = sleepingReason(session);
    if (sleeping && !GROUP_KINDS.has(bead.kind) && !reviewOpen && !(session.hasBackgroundShell)) {
      const since = activity;
      const sleepingWait = waiting || index.blockers.get(bead.id) || requestOpen;
      if (!sleepingWait && since && now - since >= settings.workerMinutes * 60000) {
        add('dormant_claim', bead.id, [sid, sleeping], since, `Claim is held by a ${sleeping} session with no recorded wait, request or review.`, { bead_id: bead.id, session_id: sid });
      }
      continue;
    }
    if (session.status !== 'idle' || session.hasBackgroundShell || session.archived || waiting || index.blockers.get(bead.id)) continue;
    if (handedOff) continue;
    const latest = history.toSorted((a, b) => stamp(b.createdAt) - stamp(a.createdAt)).at(0);
    const since = Math.max(activity, latest?.state === 'approved' ? stamp(latest.completedAt || latest.verdict?.at || latest.updatedAt) : 0);
    if (since && now - since >= settings.idleMinutes * 60000) {
      add('stalled_worker', bead.id, [sid, 'idle', since], since, 'Claimed worker is idle without a recorded handoff.', { bead_id: bead.id, session_id: sid });
    }
  }
  for (const { sessionId: sid, beadId, session, mail } of unreadMailCandidates(rt, host, cell, { doc, beads: [...ids].map(id => beads[id]), open, minutes: settings.unreadMailMinutes, now })) {
    const wake = wakeReceipt(cell, sid, mail.oldestId);
    add('unread_hive_mail', sid, mail.oldestId, mail.oldestAt,
      unreadMailReason({ sessionId: sid, beadId, mail, minutes: Math.floor((now - mail.oldestAt) / 60000), wake }),
      { bead_id: beadId, session_id: sid, mail_id: mail.oldestId, unread: mail.count, from: mail.from, wakeable: wakeable(session) });
  }
  for (const b of doc.bindings?.[cell.id] || []) {
    if (!b.active && b.unboundBecause === 'Session missing' && !b.missingSessionNotice && trackedHelperBinding(b)
      && eligibleWorkCell(rt, rt.snapshots.graph, b.beadId)?.id === cell.id) {
      add('missing_helper_recovered', b.id, b.unboundAt, b.unboundAt,
        'Automatically ended a helper binding whose session no longer exists; its reservation is resolved.',
        { bead_id: b.beadId, session_id: b.sessionId, binding_id: b.id });
    }
  }
  const reservations = workReservations(rt, rt.snapshots.graph, now).filter(r => r.cellId === cell.id);
  for (const r of reservations) {
    if (!['review', 'launch', 'helper'].includes(r.source)) continue;
    const session = r.sessionId && host?.sessions?.get?.(r.sessionId);
    if (r.sessionId && !session) {
      if (startingSession(rt, r.sessionId, now)) continue;
      add('missing_reservation_session', [r.source, r.recordId || r.beadId, r.sessionId], 'missing', stamp(r.at) || now,
        `The ${r.source} reservation's session no longer exists. Reconcile it before replacing work.`,
        { bead_id: r.beadId, session_id: r.sessionId, source: r.source, reservation_id: r.recordId });
      continue;
    }
    if (r.source !== 'helper' || !session || session.archived || session.hasBackgroundShell) continue;
    const state = sessionActivity(host, r.sessionId);
    if (!['idle', 'dormant'].includes(state)) continue;
    const bead = beads[r.beadId];
    const updated = stamp(bead.updatedAt);
    const recorded = cell.waitAnchors?.[bead.id];
    const proseAnchor = recorded && recorded.text === bead.waitingFor ? recorded.at : updated;
    const proseGrace = bead.waitingFor && proseAnchor && now - proseAnchor < settings.waitGraceMinutes * 60000;
    const requestOpen = index.asked.get(cell.id)?.has(bead.id) || index.requesters.get(cell.id)?.has(r.sessionId);
    if (proseGrace || ciWaitSuppresses(rt, host, bead, now) || structuredWait(rt.snapshots.graph, bead)
      || index.blockers.get(bead.id) || requestOpen || histories.get(bead.id)?.some(review => OPEN_REVIEW_STATES.has(review.state))) continue;
    const since = Math.max(stamp(r.at), workerLastActivity(session, bead, index.activity), index.activity.get(r.sessionId) || 0);
    const threshold = state === 'dormant' ? settings.workerMinutes : settings.idleMinutes;
    if (since && now - since >= threshold * 60000) {
      add('inactive_helper', [bead.id, r.sessionId], state, since,
        `Work retains a ${state} helper or investigator with no recorded wait, request or review. Reconcile its binding.`,
        { bead_id: bead.id, session_id: r.sessionId });
    }
  }
  const labelRepos = new Set(Object.values(doc.prLabels || {}).filter(record => record?.status === 'pending' && (record.cellIds?.includes(cell.id) || record.associations?.some(row => row.cellId === cell.id))).map(record => prRepository(record.url)?.toLowerCase()).filter(Boolean));
  for (const repo of labelRepos) {
    const failure = doc.prLabelRepos?.[repo];
    if (failure) add('pr_label_configuration', repo, 'unavailable', failure.at,
      `Hive PR labelling is unavailable for ${repo}: ${failure.message}. Repository label attempts are paused until ${new Date(failure.retryAt).toISOString()}.`, {});
  }
  for (const flag of mergeNoticeFlags(cell, beads, ids)) add(flag.kind, flag.subject, flag.state, flag.since, flag.reason, flag.fields);
  const linkedSessions = new Map();
  for (const binding of doc.bindings?.[cell.id] || []) {
    if (!binding.active || !ids.has(binding.beadId) || beads[binding.beadId]?.status !== 'closed') continue;
    const session = host?.sessions?.get?.(binding.sessionId);
    if (!session || session.archived) continue;
    if (!linkedSessions.has(binding.sessionId)) linkedSessions.set(binding.sessionId, new Set());
    linkedSessions.get(binding.sessionId).add(binding.beadId);
  }
  for (const [sid, closedIds] of linkedSessions) {
    for (const link of host.links?.get?.(sid) || []) {
      const observed = doc.prLabels?.[link.url];
      if (link.type !== 'pr' || !prRepository(link.url) || observed?.state !== 'OPEN' || observed.observationError) continue;
      for (const beadId of closedIds) {
        const bead = beads[beadId];
        const closedAt = stamp(bead.closedAt) || stamp(bead.updatedAt);
        if (!closedAt || stamp(observed.stateCheckedAt) <= closedAt) continue;
        add('closed_bead_pr', [sid, beadId, link.url], 'OPEN', stamp(bead.closedAt) || stamp(bead.updatedAt) || now,
          `Open PR ${link.url} is still linked to a session bound to closed bead ${beadId}. Relink it to its current owner or remove the stale session link.`,
          { bead_id: beadId, session_id: sid, pr_url: link.url });
      }
    }
  }
  for (const review of reviews) {
    const since = stamp(review.requestedAt) || ((review.round || 1) > 1 ? stamp(review.updatedAt) : 0) || stamp(review.createdAt);
    if (OPEN_REVIEW_STATES.has(review.state) && !review.verdict && ids.has(review.workBeadId) && beads[review.workBeadId]?.status !== 'closed' && since && now - since >= settings.reviewMinutes * 60000) {
      add('stuck_review', review.id, since, since, 'Requested review has no verdict.', { bead_id: review.workBeadId, session_id: review.reviewerSessionId || null, review_id: review.id });
    }
  }
  for (const bead of open) {
    const stale = beadApprovalStale(doc, bead.id);
    if (!stale) continue;
    const round = stale.prs[0].round;
    const review = round.review;
    const follow = savedFollow(round, stale.head);
    if (stale.prs.length === 1 && ['checking', 'reopening'].includes(follow?.state) && now - stamp(follow.at) < FOLLOW_GRACE_MS) continue;
    const next = follow?.state === 'failed' ? `Hive's automatic re-review could not start (${follow.error}); request an exact-head re-review.`
      : follow?.state === 'baseline' ? 'It predates automatic re-review; request an exact-head re-review.'
        : 'Request an exact-head re-review.';
    add('stale_approval', bead.id, [stale.approved, ...stale.prs.map(pr => pr.head)], stamp(round.verdict?.at) || now,
      `Approval is stale: ${stale.prs.map(pr => `${pr.url} ${pr.text}`).join('; ')}. Do not treat ${bead.id} as shippable. ${next}`,
      { bead_id: bead.id, session_id: bead.ownerSessionId || null, pr_url: stale.url, review_id: review?.id || null, approved_commit: stale.approved, head_sha: stale.head });
  }
  for (const { closeout: c, dueAt, reminder, owed } of closeoutAttention(rt, host, cell, settings, now)) {
    const shell = owed.some(o => o.kind === 'shell') ? ' It runs a background shell: check whether it hosts a live environment first.' : '';
    const reason = c.state === 'kept'
      ? `Kept session's review date has passed (kept because: ${c.keep.reason}). Archive it with hive_closeout_session, or keep it again with a reason and a new review_at.`
      : `Session is free and its cell(s) ${c.beadIds.join(', ')} are closed. Close it out with hive_closeout_session: archive by default, or keep it with a reason and review_at for a genuine open obligation.${shell}`;
    add('closeout_due', c.id, [c.state, dueAt, reminder], dueAt, reason, { session_id: c.sessionId, bead_ids: c.beadIds, closeout_id: c.id });
  }
  for (const message of doc.conversation[cell.id] || []) {
    const since = stamp(message.at);
    if (awaitingQueen(message) && since && now - since >= settings.messageMinutes * 60000) {
      add('unanswered_message', message.id, since, since, 'Human message is awaiting the queen’s answer.', { bead_id: message.beadId || null, session_id: cell.queenSessionId || null, message_id: message.id, thread_id: message.threadId || null });
    }
  }
  for (const drift of driftFlags(doc, cell, now)) add(drift.kind, drift.subject, 'noted', drift.since, drift.reason, drift.fields);
  return flags;
}

function idleReadyCandidate(bead, cell) {
  return bead.id !== cell.rootBeadId && bead.status === 'open' && !bead.assignee
    && !GROUP_KINDS.has(bead.kind) && !['decision', 'external', 'idea'].includes(bead.kind);
}

function syncIdleReadyAnchors(rt, host, now) {
  const graph = rt.snapshots.graph;
  const edits = [];
  for (const cell of rt.metadata.cells()) {
    const next = {};
    const ids = cell.enabled && !cell.snapshot && cell.rootBeadId && graph.beads[cell.rootBeadId] ? descendantIds(graph.beads, cell.rootBeadId) : new Set();
    const candidates = [...ids].filter(id => idleReadyCandidate(graph.beads[id], cell));
    const available = candidates.length > 0 && idleReadyAvailable(rt, host, cell, graph);
    for (const id of candidates) {
      if (!available || !idleReadyProblem(rt, host, cell, graph.beads[id], graph, now, available)) continue;
      next[id] = cell.idleReadyAnchors?.[id] || { at: now };
    }
    if (JSON.stringify(next) !== JSON.stringify(cell.idleReadyAnchors || {})) edits.push([cell.id, next]);
  }
  if (edits.length) rt.metadata.mutate(d => { for (const [id, anchors] of edits) d.cells[id].idleReadyAnchors = anchors; });
}

function syncPickupHoldAnchors(rt, host, now) {
  const beads = rt.snapshots.graph.beads;
  const edits = [];
  for (const cell of rt.metadata.cells()) {
    const next = {};
    const ids = cell.enabled && !cell.snapshot && cell.rootBeadId && beads[cell.rootBeadId] ? descendantIds(beads, cell.rootBeadId) : new Set();
    for (const id of ids) {
      const bead = beads[id];
      if (bead.status === 'closed' || !bead.pickup?.armed) continue;
      const state = pickupState(rt, host, cell, bead, rt.snapshots.graph, { now });
      if (state.state !== 'queued' || !state.reconciliation_reasons.length) continue;
      const prior = cell.pickupHoldAnchors?.[id];
      next[id] = prior?.token === bead.pickup.armToken ? prior : { token: bead.pickup.armToken, at: now };
    }
    if (JSON.stringify(next) !== JSON.stringify(cell.pickupHoldAnchors || {})) edits.push([cell.id, next]);
  }
  if (edits.length) rt.metadata.mutate(d => { for (const [id, anchors] of edits) d.cells[id].pickupHoldAnchors = anchors; });
}

function syncStaleWaitAnchors(rt, index) {
  const beads = rt.snapshots.graph.beads;
  const edits = [];
  for (const cell of rt.metadata.cells()) {
    const next = {};
    const ids = cell.enabled && !cell.snapshot && cell.rootBeadId && beads[cell.rootBeadId] ? descendantIds(beads, cell.rootBeadId) : new Set();
    for (const id of ids) {
      const bead = beads[id];
      if (bead.status === 'closed' || !(bead.waitingFor || index.blockers.get(id))) continue;
      const state = staleWaitState(bead);
      const prior = cell.staleWaitAnchors?.[id];
      next[id] = prior?.state === state ? prior : { state, at: stamp(bead.updatedAt) };
    }
    if (JSON.stringify(next) !== JSON.stringify(cell.staleWaitAnchors || {})) edits.push([cell.id, next]);
  }
  if (edits.length) rt.metadata.mutate(d => { for (const [id, anchors] of edits) d.cells[id].staleWaitAnchors = anchors; });
}

export function syncWaitAnchors(rt) {
  const beads = rt.snapshots.graph.beads;
  const edits = [];
  for (const cell of rt.metadata.cells()) {
    const next = {};
    const ids = cell.enabled && !cell.snapshot && cell.rootBeadId && beads[cell.rootBeadId] ? descendantIds(beads, cell.rootBeadId) : new Set();
    for (const b of [...ids].map(id => beads[id])) if (b?.waitingFor && b.status !== 'closed') {
      const prev = cell.waitAnchors?.[b.id];
      next[b.id] = prev?.text === b.waitingFor ? prev : { text: b.waitingFor, at: stamp(b.updatedAt) };
    }
    const old = cell.waitAnchors || {};
    if (JSON.stringify(next) !== JSON.stringify(old)) edits.push([cell.id, next]);
  }
  if (edits.length) rt.metadata.mutate(d => { for (const [id, a] of edits) d.cells[id].waitAnchors = a; });
}

const MAX_DIGESTS_PER_PASS = 10;
const DELIVERY_TIMEOUT_MS = 15000;
// Waking a dormant session relaunches its agent before the prompt lands.
const WAKE_TIMEOUT_MS = 60000;
const MAX_WAKES_PER_PASS = 2;

const NOTICE_KINDS = new Set(['missing_helper_recovered', 'blocked_status_migrated']);

export const digestType = items => items.every(({ flag }) => NOTICE_KINDS.has(flag.kind) || DRIFT_KINDS.has(flag.kind)) ? 'info' : 'action';

const digestShown = items => [...items.filter(({ flag }) => flag.kind === 'blocked_status_migrated'), ...items.filter(({ flag }) => flag.kind !== 'blocked_status_migrated').slice(0, 10)];

export function digestText(items, deferred = 0) {
  const counts = new Map();
  for (const { flag } of items) counts.set(flag.kind, (counts.get(flag.kind) || 0) + 1);
  const shown = digestShown(items);
  const threads = flag => [...new Set([flag.thread_id, ...(flag.thread_ids || [])].filter(Boolean))];
  const drift = items.some(({ flag }) => DRIFT_KINDS.has(flag.kind));
  return [
    `[Hive] Watchdog attention (private to you): ${items.length} newly flagged item(s). ${[...counts].map(([kind, count]) => `${kind}: ${count}`).join(', ')}.`,
    ...shown.map(({ cellId, flag }) => `- Cell ${cellId}: ${flag.reason} ${flag.bead_id ? `Bead ${flag.bead_id}. ` : ''}${flag.session_id ? `Session ${flag.session_id}${flag.session_link ? ` [Open session](${flag.session_link})` : ''}. ` : ''}${flag.message_id ? `Message ${flag.message_id}. ` : ''}${threads(flag).length ? `Thread ${threads(flag).join(', ')}. ` : ''}${NOTICE_KINDS.has(flag.kind) ? 'Notice only; no action needed. ' : ''}Age ${Math.floor(flag.age_ms / 60000)} minutes.`),
    'Read hive_context attention.watchdog for the full list. Update the affected cells; answer an unanswered human message in its own thread. Do not post or summarise this digest in the conversation: recovered, resolved or unchanged items need no message. Post only when the human must decide or act, or a material impact changed, in that subject\'s own thread. Do not infer completion or restart a worker automatically.',
    ...(deferred ? [`${deferred} more thread drift item(s) will follow in the next digest.`] : []),
    ...(drift ? ['Thread drift items are warnings only; the watchdog moved nothing. Keep later posts on each subject in its existing thread; do not move history or open a thread about the drift.'] : []),
  ].join('\n');
}

export function createWatchdog({ runtime: rt, host, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let running = null, stopped = false, queued = false;
  const active = () => !stopped && isCurrent(rt, host) && rt.host === host && !rt.metadata.error;
  const usable = () => active() && rt.beads.status.state === 'ready' && rt.snapshots.current.loadedAt && !rt.snapshots.current.error && rt.snapshots.hierarchyCurrent !== false;
  async function boundedDeliver(sessionId, body, { timeoutMs = DELIVERY_TIMEOUT_MS, label = 'Queen', type } = {}) {
    let timer;
    try {
      return await Promise.race([
        safeDeliver(host, sessionId, body, rt, { type }),
        new Promise(resolve => { timer = setTimer(() => resolve({ state: 'uncertain', error: `${label} delivery timed out; it may still arrive.` }), timeoutMs); timer?.unref?.(); }),
      ]);
    } finally { clearTimer(timer); }
  }
  // Wake each dormant holder once per oldest unread Hive message, through
  // host.deliver (which resumes a dormant session). Live sessions are left to
  // Agent Wrangler's own mail notification; snoozed, archived and exited ones,
  // closed cells and disabled hives are never woken. Candidates are recomputed
  // from current state just before each send, at most MAX_WAKES_PER_PASS per
  // pass, and this runs before flags are collected so the digest reports the
  // recorded outcome. A receipt stays until its message is no longer unread.
  function wakeCandidate(cellId) {
    const cell = rt.metadata.cell(cellId);
    if (!usable() || !cell?.enabled || cell.snapshot) return null;
    const index = { children: new Map() };
    for (const bead of Object.values(rt.snapshots.graph.beads)) {
      if (!index.children.has(bead.parentId)) index.children.set(bead.parentId, []);
      index.children.get(bead.parentId).push(bead.id);
    }
    const beads = rt.snapshots.graph.beads;
    const ids = new Set(), pending = cell.rootBeadId && beads[cell.rootBeadId] ? [cell.rootBeadId] : [];
    while (pending.length) { const id = pending.pop(); if (ids.has(id)) continue; ids.add(id); pending.push(...(index.children.get(id) || [])); }
    const all = [...ids].map(id => beads[id]);
    const doc = rt.metadata.read();
    return unreadMailCandidates(rt, host, cell, { doc, beads: all, open: all.filter(b => b.status !== 'closed'), minutes: watchdogSettings(cell).unreadMailMinutes, now: now() })
      .find(c => wakeable(c.session) && !wakeReceipt(cell, c.sessionId, c.mail.oldestId)) || null;
  }
  async function wakeUnreadMail() {
    for (const cell of rt.metadata.cells()) {
      // A receipt stays while its message is unread, whichever message is
      // currently oldest, so no message is ever woken for twice.
      const stale = Object.entries(cell.mailWakes || {}).flatMap(([sid, receipts]) => Object.keys(receipts || {}).filter(mailId => stillUnread(host, sid, mailId) === false).map(mailId => [sid, mailId]));
      if (stale.length) rt.metadata.mutate(d => {
        const wakes = d.cells[cell.id]?.mailWakes || {};
        for (const [sid, mailId] of stale) {
          delete wakes[sid]?.[mailId];
          if (wakes[sid] && !Object.keys(wakes[sid]).length) delete wakes[sid];
        }
      });
    }
    if (typeof host.deliver !== 'function') return;
    let wakes = 0;
    for (const { id: cellId } of rt.metadata.cells()) {
      for (let c = wakeCandidate(cellId); c && wakes < MAX_WAKES_PER_PASS; c = wakeCandidate(cellId)) {
        if (!active()) return;
        const at = now();
        rt.metadata.mutate(d => {
          const wakes = d.cells[cellId].mailWakes ||= {};
          (wakes[c.sessionId] ||= {})[c.mail.oldestId] = { state: 'sending', at };
        });
        wakes++;
        const result = await boundedDeliver(c.sessionId, wakeText({ beadId: c.beadId, mail: c.mail }), { timeoutMs: WAKE_TIMEOUT_MS, label: 'Wake' });
        rt.metadata.mutate(d => {
          const w = d.cells[cellId]?.mailWakes?.[c.sessionId]?.[c.mail.oldestId];
          if (w?.at === at) Object.assign(w, result, { finishedAt: now() });
        });
        rt.log?.(`hive: woke ${c.sessionId} for unread mail while it works on ${c.beadId}: ${result.state}`);
        rt.changed();
      }
    }
  }
  async function pass() {
    if (!active()) return;
    if (usable()) await reconcileCiWaits(rt, host, now());
    if (usable()) await resolveLinkWaits(rt, host, now());
    if (usable()) await deliverMergeNotices(rt, host, now()).catch(err => rt.log(`hive: could not deliver merge notices: ${err.message}`));
    if (!active() || (!usable() && !monitoringProblem(rt))) return;
    if (usable()) reconcileInactiveBindings(rt, host, now());
    if (usable()) syncCloseouts(rt, host, now());
    if (usable()) await syncHandoverLinks(rt, host, { deliver: boundedDeliver, now }).catch(err => rt.log(`hive: could not relink handed-over PRs: ${err.message}`));
    if (active() && !rt.metadata.error) await nudgeIdleQueens(rt, host, { deliver: boundedDeliver, now, windowFor: cell => watchdogSettings(cell).messageMinutes * 60000 }).catch(err => rt.log(`hive: could not nudge an idle queen: ${err.message}`));
    const index = watchdogIndex(rt, host);
    if (usable()) {
      saveWorkerActivity(rt, host, index.activity);
      syncWaitAnchors(rt);
      syncStaleWaitAnchors(rt, index);
      syncIdleReadyAnchors(rt, host, now());
      syncPickupHoldAnchors(rt, host, now());
      syncThreadDrift(rt, now());
    }
    if (usable()) await wakeUnreadMail().catch(err => rt.log(`hive: could not wake a worker for unread mail: ${err.message}`));
    if (!active()) return;
    const changes = new Map(), groups = new Map();
    for (const cell of rt.metadata.cells()) {
      const flags = collectWatchdog(rt, host, cell, now(), index);
      const previous = cell.watchdogFlags || {};
      const next = { ...(usable() ? {} : previous), ...Object.fromEntries(flags.map(flag => [flag.id, previous[flag.id] ? { ...previous[flag.id], ...flag } : { ...flag, episodeAt: now(), noticed: {} }])) };
      if (Object.keys(previous).some(id => !next[id]) || flags.some(flag => !previous[flag.id] || previous[flag.id].reason !== flag.reason || previous[flag.id].since !== flag.since)) changes.set(cell.id, next);
      const queen = cell.queenSessionId;
      const key = `${queen}:${cell.queenGeneration || 0}`;
      // A wakeable unread-mail flag waits for its wake outcome (it may have been
      // capped out this pass) so the queen's one notice reports that outcome.
      const awaitingWake = flag => flag.kind === 'unread_hive_mail' && flag.wakeable && typeof host.deliver === 'function' && !wakeReceipt(rt.metadata.cell(cell.id), flag.session_id, flag.mail_id);
      for (const flag of flags) if (!next[flag.id].noticed?.[key] && queen && !awaitingWake(flag)) {
        if (!groups.has(queen)) groups.set(queen, []);
        groups.get(queen).push({ cellId: cell.id, key, flag });
      }
    }
    if (changes.size) {
      rt.metadata.mutate(d => { for (const [cellId, flags] of changes) d.cells[cellId].watchdogFlags = flags; });
      rt.changed();
    }
    let attempts = 0;
    for (const [queen, candidates] of groups) {
      if (!active() || attempts >= MAX_DIGESTS_PER_PASS) return;
      const recipient = host.sessions?.get?.(queen);
      if (!recipient || recipient.archived || typeof host.deliver !== 'function') continue;
      const currentFlags = new Map();
      const currentIndex = watchdogIndex(rt, host);
      for (const { cellId } of candidates) if (!currentFlags.has(cellId)) {
        const cell = rt.metadata.cell(cellId);
        currentFlags.set(cellId, new Set(collectWatchdog(rt, host, cell, now(), currentIndex).map(flag => flag.id)));
      }
      const eligible = candidates.filter(({ cellId, key, flag }) => {
        const cell = rt.metadata.cell(cellId);
        return cell?.enabled && !cell.snapshot && cell.queenSessionId === queen && key === `${queen}:${cell.queenGeneration || 0}`
          && currentFlags.get(cellId).has(flag.id) && !cell.watchdogFlags?.[flag.id]?.noticed?.[key];
      });
      const shown = new Set(digestShown(eligible));
      const items = eligible.filter(item => shown.has(item) || !DRIFT_KINDS.has(item.flag.kind));
      if (!items.length) continue;
      const at = now();
      rt.metadata.mutate(d => {
        for (const { cellId, key, flag } of items) {
          d.cells[cellId].watchdogFlags[flag.id].noticed[key] = { state: 'sending', at };
          if (flag.kind === 'missing_helper_recovered') {
            const binding = d.bindings[cellId]?.find(b => b.id === flag.binding_id);
            if (binding) binding.missingSessionNotice = { state: 'sending', at };
          }
          if (flag.kind === 'blocked_status_migrated') for (const id of flag.migrated_bead_ids) d.cells[cellId].blockedMigrations[id].notice = { state: 'sending', at };
          const event = d.cells[cellId].linkWaits?.[flag.bead_id]?.resolution;
          if (flag.kind === 'prerequisites_resolved' && event?.id === flag.resolution_id) event.notice = { state: 'sending', at };
          if (DRIFT_KINDS.has(flag.kind)) markDriftNotice(d, cellId, flag.drift_id, { state: 'sending', at });
        }
      });
      attempts++;
      const result = await boundedDeliver(queen, digestText(items, eligible.length - items.length), { type: digestType(items) });
      if (!active()) return;
      rt.metadata.mutate(d => {
        for (const { cellId, key, flag } of items) {
          if (flag.kind === 'missing_helper_recovered') {
            const binding = d.bindings[cellId]?.find(b => b.id === flag.binding_id);
            if (binding?.missingSessionNotice?.at === at) Object.assign(binding.missingSessionNotice, result);
            delete d.cells[cellId].watchdogFlags[flag.id];
          }
          if (flag.kind === 'blocked_status_migrated') {
            for (const id of flag.migrated_bead_ids) Object.assign(d.cells[cellId].blockedMigrations[id].notice, result);
            delete d.cells[cellId].watchdogFlags[flag.id];
          }
          const receipt = d.cells[cellId]?.watchdogFlags?.[flag.id]?.noticed?.[key];
          if (receipt?.at === at) Object.assign(receipt, result);
          const event = d.cells[cellId]?.linkWaits?.[flag.bead_id]?.resolution;
          if (flag.kind === 'prerequisites_resolved' && event?.id === flag.resolution_id) {
            if (event.notice?.at === at) Object.assign(event.notice, result);
            delete d.cells[cellId].watchdogFlags[flag.id];
          }
          if (DRIFT_KINDS.has(flag.kind)) {
            markDriftNotice(d, cellId, flag.drift_id, { state: 'sending', at, ...result });
            delete d.cells[cellId].watchdogFlags[flag.id];
          }
        }
      });
      rt.changed();
    }
  }
  function run() {
    if (!active()) return Promise.resolve();
    if (!running) running = pass().catch(err => rt.log(`hive: watchdog failed: ${err.message}`)).finally(() => { running = null; });
    return running;
  }
  return {
    run,
    schedule() {
      if (queued || running || !active()) return;
      queued = true;
      queueMicrotask(() => { queued = false; void run(); });
    },
    stop() { stopped = true; },
  };
}
