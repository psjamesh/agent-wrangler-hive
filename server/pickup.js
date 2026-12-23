import { assertAllowedModel } from './review-policy.js';
import crypto from 'node:crypto';
import path from 'node:path';
import { actorFor, descendantIds, GROUP_KINDS, normalizeIssue, openDescendants } from './bead-model.js';
import { requireBeadAccess, requireQueen, resolveCaller } from './access.js';
import { ADMISSION_LOCK, capacity, exportedGraph, RESERVED_LAUNCH_STATES } from './admission.js';
import { HiveError, waitForWritable, journaled, text, withLocks } from './ops.js';
import { assertCurrent, isCurrent } from './lifetime.js';
import { newId } from './metadata-store.js';
import { OPEN_REVIEW_STATES } from './review-state.js';
import { launchRate } from './launch-budget.js';
import { spawnWorker, workerLaunchInFlight } from './workers.js';
import { ungovernedDescendants } from './tracking.js';
import { safeDeliver } from './sessions.js';
import { hasOpenRequest } from './human-wait.js';

const UNSETTLED = new Set(['pending', 'partial', 'uncertain']);
const ATTENTION = new Set(['uncertain', 'refused', 'abandoned', 'cancelled']);
const MAX_PRESTART_RETRIES = 2;
const PASS_MIN_GAP_MS = 2000;

export function pickupReadUnavailable(message) {
  return Object.assign(new HiveError(message, 'refused'), { pickupRetryable: true });
}

export function briefDigest(bead, cellId) {
  return crypto.createHash('sha256').update(JSON.stringify([cellId, bead.parentId, bead.kind, bead.goal, bead.acceptance, bead.nextAction])).digest('hex');
}

export function catalogHold(message, cause) {
  return Object.assign(new HiveError(message, 'busy'), { pickupCause: cause });
}

export async function validatePickupProfile(rt, host, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HiveError('A readiness mark needs a launch profile: agent, model, effort and cwd.');
  const profile = {};
  for (const key of ['agent', 'model', 'cwd']) profile[key] = text(input[key], key, 2000, { required: true });
  assertAllowedModel(profile);
  if (!path.isAbsolute(profile.cwd)) throw new HiveError('The worker cwd must be an absolute folder.');
  if (input.effort === undefined || typeof input.effort !== 'string') throw new HiveError('Choose an effort, or an empty effort for a provider without effort control.');
  profile.effort = text(input.effort, 'effort', 120);
  profile.intent = text(input.intent, 'intent', 12000) || 'Own this bounded deliverable. Report results and questions to the current queen by Agent Wrangler mail.';
  if (input.worktree !== undefined) {
    const w = input.worktree;
    if (!w || typeof w !== 'object' || Array.isArray(w) || Object.keys(w).some(k => !['branch', 'folderName', 'auto', 'base'].includes(k)) || ['branch', 'folderName', 'base'].some(k => w[k] !== undefined && (typeof w[k] !== 'string' || w[k].length > 2000)) || (w.auto !== undefined && typeof w.auto !== 'boolean')) throw new HiveError('Invalid pickup worktree specification.');
    profile.worktree = structuredClone(w);
  }
  if (typeof host.agents?.list !== 'function') throw catalogHold('Worker profiles cannot be validated: agents:read is unavailable.', 'catalog-unavailable');
  let catalog;
  try { catalog = await host.agents.list(); }
  catch {
    assertCurrent(rt, host);
    throw catalogHold('Worker model catalog could not be read; waiting for availability.', 'catalog-unavailable');
  }
  if (!Array.isArray(catalog)) throw catalogHold('Worker model catalog is unavailable.', 'catalog-unavailable');
  assertCurrent(rt, host);
  const agent = catalog.find(a => a.id === profile.agent && a.available === true);
  const model = agent?.models?.find(m => m.value === profile.model);
  if (!model || typeof model.resolved !== 'string' || !model.resolved) throw catalogHold('The worker provider/model is unavailable or its resolved identity is unknown.', 'model-unavailable');
  assertAllowedModel({ ...profile, resolvedModel: model.resolved });
  const efforts = model.efforts ?? (agent.efforts || []).map(e => e.value);
  if (efforts.length ? !efforts.includes(profile.effort) : profile.effort !== '') throw new HiveError('Choose an explicit supported effort for this model.', 'refused');
  profile.resolvedModel = model.resolved;
  return profile;
}

function receipt(rt, bead) {
  const r = rt.metadata.read().pickupReceipts?.[bead.id];
  return r?.token === bead.pickup?.armToken ? r : null;
}

export function pickupCell(rt, graph, beadId) {
  const roots = new Map(Object.values(rt.metadata.read().cells || {}).map(c => [c.rootBeadId, c]));
  const seen = new Set();
  for (let b = graph.beads[beadId]; b && !seen.has(b.id); b = graph.beads[b.parentId]) {
    if (roots.has(b.id)) return roots.get(b.id);
    seen.add(b.id);
  }
  return null;
}

export function pickupConsumed(doc, bead) {
  const token = bead.pickup?.armToken;
  const attempt = token && doc.pickupAttempts?.[token];
  return attempt?.retryPending ? null : attempt;
}

export function consumePickup(doc, bead, fields = {}) {
  if (!bead) return;
  const token = bead.pickup?.armToken;
  (doc.defaultPickupSpent ||= {})[bead.id] ||= { at: Date.now(), ...fields };
  if (!token || pickupConsumed(doc, bead)) return;
  const retryCount = doc.pickupAttempts?.[token]?.retryCount || 0;
  (doc.pickupAttempts ||= {})[token] = { retryCount, token, cellId: bead.pickup.cellId, beadId: bead.id, at: Date.now(), ...fields };
}

export function retryUnsubmittedPickup(doc, launch, bead, reason) {
  const attempt = doc.pickupAttempts?.[launch?.armToken];
  if (!launch || !['reserved', 'refused'].includes(launch.state) || launch.source !== 'automatic' || launch.startupPhase !== 'reserved' || launch.sessionId || launch.claimStarted
    || attempt?.launchId !== launch.id || attempt.retryPending || (attempt.retryCount || 0) >= MAX_PRESTART_RETRIES
    || bead?.pickup?.armToken !== launch.armToken || !bead.pickup.armed || bead.assignee || bead.status !== 'open'
    || Object.values(doc.bindings || {}).some(list => list.some(b => b.workerLaunchId === launch.id))
    || Object.values(doc.operations || {}).some(o => UNSETTLED.has(o.state) && (o.beadIds?.includes(bead.id) || o.intent?.beadId === bead.id))) return false;
  Object.assign(launch, { state: 'refused', error: reason, updatedAt: Date.now() });
  Object.assign(attempt, { retryPending: true, retryCount: (attempt.retryCount || 0) + 1 });
  if (doc.pickupRates?.starts) doc.pickupRates.starts = doc.pickupRates.starts.filter(s => s.launchId !== launch.id);
  return true;
}

export function managedPickupReceipt(rt, before, after) {
  if (!before?.pickup?.armed || !after) return;
  const r = receipt(rt, before);
  if (!r || r.nativeVersion !== before.updatedAt || before.pickup.armToken !== after.pickup?.armToken) return;
  rt.metadata.mutate(d => {
    d.pickupReceipts[before.id] = { ...r, nativeVersion: after.updatedAt, ...(briefDigest(before, before.pickup.cellId) !== briefDigest(after, before.pickup.cellId) ? { heldReason: 'The executable brief changed; deliberate rearm is required' } : {}) };
  });
}

export function structuralPickupReasons(rt, graph, bead, { launchId = null, ownOperationId = null, requireBrief = true } = {}) {
  if (!bead) return ['Bead is missing'];
  const reasons = [];
  if (bead.status !== 'open') reasons.push(`Work is ${bead.status}`);
  if (bead.assignee) reasons.push('Work is already assigned');
  if (GROUP_KINDS.has(bead.kind) || ['external', 'decision'].includes(bead.kind)) reasons.push('Only bounded work items can be picked up');
  if (requireBrief && (!bead.goal?.trim() || !bead.acceptance?.trim())) reasons.push('Work needs a goal and acceptance criteria');
  if (bead.waitingFor || bead.isBlocked) reasons.push(bead.waitingFor || 'Native blocked state needs reconciliation');
  if (openDescendants(graph.beads, bead.id).length) reasons.push('Work has open descendants');
  for (const edge of graph.edges) if (edge.dependent === bead.id && edge.blocking && graph.beads[edge.prerequisite]?.status !== 'closed') reasons.push(`Waiting on prerequisite ${edge.prerequisite}`);
  const doc = rt.metadata.read();
  if (Object.values(doc.reviews || {}).some(r => r.workBeadId === bead.id && OPEN_REVIEW_STATES.has(r.state))) reasons.push('Work has an open review');
  if (Object.values(doc.operations || {}).some(o => o.id !== ownOperationId && UNSETTLED.has(o.state) && (o.beadIds?.includes(bead.id) || o.intent?.beadId === bead.id))) reasons.push('A Beads write or claim needs reconciliation');
  if (Object.values(doc.workerLaunches || {}).some(l => l.id !== launchId && l.beadId === bead.id && RESERVED_LAUNCH_STATES.has(l.state))) reasons.push('A worker launch needs reconciliation');
  return reasons;
}

export function inheritedWorkerProfile(graph, bead) {
  let profile = bead?.pickup?.workerProfile || null;
  let template;
  let auto;
  const seen = new Set();
  for (let parent = graph.beads[bead?.parentId]; parent && !seen.has(parent.id); parent = graph.beads[parent.parentId]) {
    seen.add(parent.id);
    if (parent.kind !== 'workstream') continue;
    if (auto === undefined && typeof parent.pickup?.auto === 'boolean') auto = parent.pickup.auto;
    if (!profile && parent.pickup?.workerProfile) profile = parent.pickup.workerProfile;
    if (template === undefined && parent.pickup?.workerProfile) template = parent.pickup.briefTemplate || '';
    if (parent.pickup?.profileBoundary) break;
  }
  return { profile, template: template || '', auto: auto === true };
}

function deliveryPickupReasons(rt, bead) {
  const doc = rt.metadata.read();
  const reasons = [];
  const prs = Object.values(doc.prLabels || {}).filter(pr => pr.beadIds?.includes(bead.id) || pr.associations?.some(a => a.beadId === bead.id));
  if (prs.some(pr => !['MERGED', 'CLOSED'].includes(pr.state))) reasons.push('Work has an open or unconfirmed PR');
  if (Object.values(doc.reviews || {}).some(r => r.workBeadId === bead.id && r.state === 'approved')) reasons.push('Approved work awaits delivery');
  if ((bead.evidence || []).some(e => ['handoff', 'merge-wait', 'install-wait', 'delivery-wait', 'merge', 'install'].includes(e.kind))) reasons.push('Work has a recorded merge or install handoff');
  if ((bead.evidence || []).some(e => e.kind === 'pr' && e.url && !prs.some(pr => pr.url === e.url && ['MERGED', 'CLOSED'].includes(pr.state)))) reasons.push('Work has PR evidence awaiting delivery');
  return reasons;
}

function replacementPickupReason(rt, bead) {
  const doc = rt.metadata.read();
  return bead && (doc.defaultPickupSpent?.[bead.id] || Object.values(doc.workerLaunches || {}).some(l => l.beadId === bead.id) || Object.values(doc.bindings || {}).some(list => list.some(b => b.beadId === bead.id)))
    ? 'A previous claim, completion or worker launch prevents an automatic replacement; the queen must explicitly rearm work' : null;
}

function defaultOnlyReasons(rt, cell, bead, requested = null, now = Date.now()) {
  const reasons = deliveryPickupReasons(rt, bead);
  if (requested ? requested.has(bead.id) : hasOpenRequest(rt.metadata.read(), cell?.id, bead.id)) reasons.push('Work has an open input request');
  if (bead.resume?.afterBead || bead.resume?.reviewAt) reasons.push('Work has an explicit resume condition');
  if (Number.isFinite(bead.pickup?.notBefore) && now < bead.pickup.notBefore) reasons.push('New work is in its two-minute setup grace period');
  return reasons;
}

function defaultLaunchProfile(graph, bead) {
  const { profile, template } = inheritedWorkerProfile(graph, bead);
  if (!profile) return null;
  const intent = [profile.intent || 'Own this bounded deliverable. Report results and questions to the current queen by Agent Wrangler mail.', template].filter(Boolean).join('\n\n');
  return { ...profile, intent };
}

export function defaultPickupCandidate(rt, cell, bead, graph = rt.snapshots.graph, requested = null, now = Date.now()) {
  if (!cell || !bead || bead.id === cell.rootBeadId || pickupCell(rt, graph, bead.id)?.id !== cell.id) return false;
  if (Object.values(rt.metadata.read().operations || {}).some(o => o.cellId === cell.id && o.kind === 'reorganise' && o.intent?.pickup && UNSETTLED.has(o.state))) return false;
  if (bead.pickup?.armToken || bead.pickup?.held || bead.pickup?.armed === false) return false;
  if (replacementPickupReason(rt, bead)) return false;
  if (['investigation', 'decision', 'external', 'idea'].includes(bead.kind)) return false;
  if (!bead.pickup?.automatic && !inheritedWorkerProfile(graph, bead).auto) return false;
  return !structuralPickupReasons(rt, graph, bead).length && !defaultOnlyReasons(rt, cell, bead, requested, now).length;
}

export function idleReadyAvailable(rt, host, cell, graph = rt.snapshots.graph) {
  const usage = capacity(rt, graph);
  return (!usage.limit || Boolean(usage.available)) && !cellReasons(rt, host, cell).length;
}

export function idleReadyProblem(rt, host, cell, bead, graph = rt.snapshots.graph, now = Date.now(), available = null) {
  if (!cell || !bead || bead.status !== 'open' || bead.assignee || bead.id === cell.rootBeadId || pickupCell(rt, graph, bead.id)?.id !== cell.id) return null;
  if (['decision', 'external', 'idea'].includes(bead.kind)) return null;
  if (structuralPickupReasons(rt, graph, bead).length || defaultOnlyReasons(rt, cell, bead, null, now).length) return null;
  if (!(available ?? idleReadyAvailable(rt, host, cell, graph))) return null;
  const mark = bead.pickup || {};
  if (mark.armed) {
    const state = pickupState(rt, host, cell, bead, graph, { now });
    if (state.state === 'queued' && state.reconciliation_reasons.length) return null;
    if (!mark.held && !['consumed', 'attention'].includes(state.state)) return null;
  }
  const inherited = inheritedWorkerProfile(graph, bead);
  const profile = mark.profile || inherited.profile;
  const reasons = [];
  if ((!mark.armed && replacementPickupReason(rt, bead)) || pickupConsumed(rt.metadata.read(), bead)) reasons.push('Work needs explicit rearm after a previous claim, binding or worker launch');
  if (mark.held) reasons.push('Automatic pickup is held');
  else if (bead.kind === 'investigation' || mark.armed === false || (!mark.automatic && !inherited.auto)) reasons.push('Work is unmarked and needs explicit pickup');
  if (!profile) reasons.push('No worker profile is configured on this cluster or its ancestors');
  return reasons.length ? reasons.join('; ') : null;
}

export function defaultPickupProblem(rt, host, cell, bead, graph = rt.snapshots.graph, requested = null, now = Date.now()) {
  if (!defaultPickupCandidate(rt, cell, bead, graph, requested, now)) return null;
  const usage = capacity(rt, graph);
  if (usage.limit && !usage.available) return null;
  const reasons = cellReasons(rt, host, cell);
  if (reasons.length) return reasons.join('; ');
  const { profile } = inheritedWorkerProfile(graph, bead);
  if (!profile) return 'No worker profile is configured on this cluster or its ancestors';
  if (!profile.cwd || !path.isAbsolute(profile.cwd)) return 'Default worker profile needs an absolute working folder (cwd)';
  if (!profile.agent || !profile.model || typeof profile.effort !== 'string') return 'Default worker profile needs agent, model and effort';
  return rt.metadata.read().defaultPickupProblems?.[bead.id]?.reason || null;
}

export async function setWorkerProfile(rt, host, { cellId, beadId, profile, briefTemplate = '', auto = false }) {
  await waitForWritable(rt);
  const cell = rt.metadata.cell(cellId);
  if (!cell || cell.snapshot || cell.retired) throw new HiveError('Choose an editable hive.');
  if (typeof auto !== 'boolean') throw new HiveError('auto must be true or false.');
  const template = text(briefTemplate, 'brief template', 12000);
  const selected = profile === null ? null : await validatePickupProfile(rt, host, profile);
  assertCurrent(rt, host);
  return withLocks([ADMISSION_LOCK, `bead:${beadId}`], async () => {
    const graph = await rt.beads.loadSnapshot({ all: true });
    assertCurrent(rt, host);
    const bead = graph.beads[beadId];
    if (!bead || bead.kind !== 'workstream' || pickupCell(rt, graph, beadId)?.id !== cellId) throw new HiveError('Choose a cluster in this hive.');
    if (Object.values(rt.metadata.read().operations || {}).some(o => UNSETTLED.has(o.state) && (o.beadIds?.includes(beadId) || o.intent?.beadId === beadId))) throw new HiveError('Reconcile the earlier cluster write before saving its profile.', 'conflict');
    const mark = { ...bead.pickup, workerProfile: selected, briefTemplate: template, auto: selected ? auto : false };
    delete mark.profileBoundary;
    const out = await journaled(rt, { kind: 'set-pickup', cellId, actor: 'aw:human', summary: `Set worker profile for ${beadId}`, beadIds: [beadId], intent: { beadId, pickup: mark } }, async (opId, phase) => {
      phase.attempted = true;
      await rt.beads.update(beadId, { pickup: mark }, 'aw:human', context => {
        assertCurrent(rt, host);
        const fresh = exportedGraph(context).beads[beadId];
        const current = rt.metadata.cell(cellId);
        if (!current || current.snapshot || current.retired || !fresh || fresh.kind !== 'workstream' || fresh.updatedAt !== bead.updatedAt) throw new HiveError('The cluster changed; reopen its profile.', 'conflict');
      });
      phase.applied = true;
      rt.metadata.mutate(d => {
        for (const [id, problem] of Object.entries(d.defaultPickupProblems || {})) if (problem.cellId === cellId) delete d.defaultPickupProblems[id];
      });
    });
    await rt.snapshots.refresh();
    rt.pickup?.schedule();
    return { op_id: out.opId, cellId, beadId, profile: selected };
  });
}

export function pickupBlockingSessions(rt, host, cell, graph = rt.snapshots.graph) {
  return cell ? ungovernedDescendants(rt, host, cell, Object.values(graph?.beads || {}).filter(b => b.status !== 'closed')).filter(s => s.live).map(s => s.session_id).sort() : [];
}

function cellReasons(rt, host, cell, blockingSessions = pickupBlockingSessions(rt, host, cell)) {
  if (!cell) return ['Hive is disabled, retired or a snapshot'];
  const reasons = [];
  if (!cell.enabled || cell.snapshot || cell.retired) reasons.push('Hive is disabled, retired or a snapshot');
  if (cell.setup?.state !== 'ready' || !cell.rootBeadId) reasons.push('Hive setup is incomplete');
  const task = host?.tasks?.get?.(cell.taskId);
  if (!task || task.archived) reasons.push('Task is missing or archived');
  const queen = host?.sessions?.get?.(cell.queenSessionId);
  if (!queen || queen.archived || queen.status === 'exited') reasons.push('Current queen is missing, archived or exited');
  if (Object.values(rt.metadata.read().launches || {}).some(l => l.cellId === cell.id && ['pending', 'bound', 'uncertain'].includes(l.state))) reasons.push('Queen transition needs reconciliation');
  if (blockingSessions.length) reasons.push(`Live untracked descendant sessions need queen reconciliation: ${blockingSessions.join(', ')}`);
  return reasons;
}

export function pickupState(rt, host, cell, bead, graph = rt.snapshots.graph, { launchId = null, ownOperationId = null, now = Date.now(), checkVersion = true, rates = true, ignoreProfileHold = false, checkHierarchy = true } = {}) {
  const mark = bead?.pickup;
  const unmarked = { ...mark, armed: false, eligible: false, state: 'unmarked', reason: 'Not marked ready for pickup' };
  if (!mark?.armToken) {
    const legacyHeld = bead && !GROUP_KINDS.has(bead.kind) && !['investigation', 'decision', 'external', 'idea'].includes(bead.kind) && !mark?.automatic && !inheritedWorkerProfile(graph, bead).auto;
    return { ...unmarked, held: Boolean(mark?.held || legacyHeld), reason: mark?.held ? 'Automatic pickup is held' : replacementPickupReason(rt, bead) || (legacyHeld ? 'Existing work is held until unheld or its cluster enables auto' : defaultPickupProblem(rt, host, cell, bead, graph, null, now) || (defaultPickupCandidate(rt, cell, bead, graph, null, now) ? 'Scoped work uses its nearest cluster worker profile' : unmarked.reason)) };
  }
  const attempt = pickupConsumed(rt.metadata.read(), bead);
  const launch = attempt?.launchId && rt.metadata.read().workerLaunches?.[attempt.launchId];
  const base = { ...mark, nativeVersion: receipt(rt, bead)?.nativeVersion, eligible: false, launchId: launch?.id };
  if (attempt && attempt.launchId !== launchId) return { ...base, state: launch && ['reserved', 'binding', 'claimed'].includes(launch.state) ? 'starting' : launch && ATTENTION.has(launch.state) ? 'attention' : 'consumed', reason: (launch && ATTENTION.has(launch.state) ? launch.error : '') || (launch?.state === 'launched' ? 'Worker launched; readiness was consumed' : 'Readiness was consumed; deliberate rearm is required') };
  if (!mark.armed) return unmarked;
  const blockingSessions = pickupBlockingSessions(rt, host, cell, graph);
  const reasons = cellReasons(rt, host, cell, blockingSessions);
  if (mark.source === 'default' || mark.armedBy === 'hive:default') reasons.push(...defaultOnlyReasons(rt, cell, bead, null, now));
  const hold = rt.metadata.read().pickupHolds?.[bead.id];
  if (!ignoreProfileHold && hold?.token === mark.armToken && hold.reason) reasons.push(hold.reason);
  if (receipt(rt, bead)?.heldReason) reasons.push(receipt(rt, bead).heldReason);
  if (checkHierarchy && (rt.snapshots.current?.error || rt.snapshots.hierarchyCurrent === false)) reasons.push('Current Beads hierarchy is incomplete');
  if (cell && (!descendantIds(graph.beads, cell.rootBeadId).has(bead.id) || bead.id === cell.rootBeadId || mark.cellId !== cell.id || pickupCell(rt, graph, bead.id)?.id !== cell.id)) reasons.push('Bead moved outside its authorized hive');
  if (typeof mark.armToken !== 'string' || !mark.profile || typeof mark.profileRevision !== 'string') reasons.push('Readiness record or worker profile is invalid');
  if (mark.briefDigest !== briefDigest(bead, cell?.id)) reasons.push('The executable brief changed; rearm after review');
  if (checkVersion && (!receipt(rt, bead)?.nativeVersion || receipt(rt, bead).nativeVersion !== bead.updatedAt)) reasons.push('Native version changed or arming receipt is unconfirmed; reconcile and rearm');
  const reconciliationReasons = [...reasons];
  if (mark.held) reasons.push('Automatic pickup is held');
  reasons.push(...structuralPickupReasons(rt, graph, bead, { launchId, ownOperationId }));
  if (!launchId) {
    const usage = capacity(rt, graph);
    if (usage.limit && usage.available === 0) reasons.push('Waiting for global work capacity');
    if (rates) {
      const rate = launchRate(rt.metadata.read(), cell?.id, now);
      if (rate.reason) reasons.push(rate.reason);
    }
  }
  return { ...base, eligible: !reasons.length, state: reasons.length ? 'queued' : 'ready', blocking_session_ids: blockingSessions, reconciliation_reasons: reconciliationReasons, reason: reasons[0] || 'Ready for pickup', reasons };
}

export function assertPickupAuthorization(rt, host, launch, graph, { ownOperationId = null, checkVersion = true, checkHierarchy = true } = {}) {
  const cell = rt.metadata.cell(launch.cellId);
  if (!cell || (launch.taskId && cell.taskId !== launch.taskId) || cell.queenSessionId !== launch.authorizedBy || (cell.queenGeneration || 0) !== launch.queenGeneration) throw new HiveError('Pickup queen authority changed.', 'refused');
  if (launch.profileObservedAt && Date.now() - launch.profileObservedAt > 60000) throw pickupReadUnavailable('Pickup profile observation expired before startup.');
  const bead = graph.beads[launch.beadId];
  if (launch.profile && JSON.stringify(launch.profile) !== JSON.stringify(bead?.pickup?.profile)) throw new HiveError('Pickup profile changed.', 'refused');
  if (bead?.pickup?.armToken !== launch.armToken || bead.pickup.profileRevision !== launch.profileRevision) throw new HiveError('Pickup readiness or profile changed.', 'refused');
  const state = pickupState(rt, host, cell, bead, graph, { launchId: launch.id, ownOperationId, checkVersion, checkHierarchy, rates: false });
  if (!state.eligible) throw state.reason === 'Current Beads hierarchy is incomplete' ? pickupReadUnavailable(state.reason) : new HiveError(state.reason, 'refused');
}

export function assertPickupClaimed(rt, host, launch, graph, sid) {
  const bead = graph.beads[launch.beadId];
  if (!bead || bead.status !== 'in_progress' || bead.assignee !== actorFor(sid)) throw new HiveError('Pickup ownership changed before first action.', 'refused');
  const beforeClaim = { ...graph, beads: { ...graph.beads, [bead.id]: { ...bead, status: 'open', assignee: null } } };
  assertPickupAuthorization(rt, host, launch, beforeClaim, { checkVersion: false, checkHierarchy: false });
}

export async function setPickup(rt, host, actor, input, { automatic = false, now = Date.now } = {}) {
  await waitForWritable(rt);
  const human = actor.sessionId === null;
  if (!human) requireQueen(resolveCaller(rt, host, actor.sessionId, actor.cell.id), 'mark work ready for pickup');
  const { cell } = requireBeadAccess(rt, actor, input.bead_id);
  if (input.hold !== undefined) return setPickupHold(rt, host, actor, input);
  if (typeof input.ready !== 'boolean') throw new HiveError('ready must be true or false.');
  const candidateProfile = input.profile || rt.snapshots.graph.beads[input.bead_id]?.pickup?.profile;
  const profile = input.ready ? await validatePickupProfile(rt, host, candidateProfile) : null;
  assertCurrent(rt, host);
  if (automatic && candidateProfile.resolvedModel && candidateProfile.resolvedModel !== profile.resolvedModel) throw new HiveError('Default worker model resolution changed; save the profile again.', 'refused');
  return withLocks([ADMISSION_LOCK, `bead:${input.bead_id}`], async () => {
    await waitForWritable(rt);
    if (!human) requireQueen(resolveCaller(rt, host, actor.sessionId, cell.id), 'mark work ready for pickup');
    const graph = await rt.beads.loadSnapshot({ all: true });
    assertCurrent(rt, host);
    const bead = graph.beads[input.bead_id];
    if (!bead || !descendantIds(graph.beads, cell.rootBeadId).has(bead.id) || bead.id === cell.rootBeadId) throw new HiveError('Mark a work bead below this hive goal.');
    if (Object.values(rt.metadata.read().operations || {}).some(o => UNSETTLED.has(o.state) && (o.beadIds?.includes(bead.id) || o.intent?.beadId === bead.id))) throw new HiveError('Reconcile the earlier Beads write before changing pickup readiness.', 'conflict');
    if (automatic && !defaultPickupCandidate(rt, rt.metadata.cell(cell.id), bead, graph, null, now())) throw new HiveError('Work is no longer eligible for default pickup.', 'busy');
    if (automatic && JSON.stringify(defaultLaunchProfile(graph, bead)) !== JSON.stringify(candidateProfile)) throw new HiveError('The inherited worker profile changed before pickup.', 'busy');
    const markingActor = automatic ? 'hive:default' : actorFor(actor.sessionId);
    const previous = bead.pickup;
    if (input.ready && previous?.armed && !input.rearm && !pickupConsumed(rt.metadata.read(), bead) && receipt(rt, bead)?.nativeVersion === bead.updatedAt && !receipt(rt, bead)?.heldReason && previous.briefDigest === briefDigest(bead, cell.id) && (!profile || JSON.stringify(profile) === JSON.stringify(previous.profile))) return { bead_id: bead.id, pickup: pickupState(rt, host, cell, bead, graph) };
    if (input.ready && previous?.armToken) {
      if (!input.rearm || input.expected_token !== previous.armToken || !text(input.reason, 'reason', 2000)) throw new HiveError('Rearm needs rearm: true, the expected_token and a reason.', 'conflict');
      const old = pickupConsumed(rt.metadata.read(), bead);
      const launch = old?.launchId && rt.metadata.read().workerLaunches[old.launchId];
      if (bead.assignee || launch && (RESERVED_LAUNCH_STATES.has(launch.state) || launch.sessionId && host.sessions.get(launch.sessionId) && !host.sessions.get(launch.sessionId).archived)) throw new HiveError('Reconcile the previous launch/session and claim before rearming.', 'conflict');
    }
    if (input.ready && bead.status === 'proposed') throw new HiveError(`${bead.id} is proposed: nobody plans to start it. Promote it with hive_update_bead (status "open") before marking it ready.`, 'refused');
    if (input.ready && (GROUP_KINDS.has(bead.kind) || ['external', 'decision'].includes(bead.kind) || !bead.goal.trim() || !bead.acceptance.trim() || bead.status === 'closed')) throw new HiveError('Readiness needs an open bounded work item with goal and acceptance.');
    const selected = profile || previous?.profile;
    if (input.ready && !selected) throw new HiveError('A readiness mark needs a valid launch profile.');
    const mark = input.ready ? { armed: true, source: automatic ? 'default' : 'explicit', armToken: newId('arm'), armedBy: automatic ? 'hive:default' : actorFor(actor.sessionId), armedAt: Date.now(), cellId: cell.id, profileRevision: newId('profile'), profile: selected, briefDigest: briefDigest(bead, cell.id) } : { ...previous, armed: false, held: true };
    const out = await journaled(rt, { kind: 'set-pickup', cellId: cell.id, actor: markingActor, summary: `${input.ready ? 'Arm' : 'Disarm'} pickup ${bead.id}`, beadIds: [bead.id], intent: { beadId: bead.id, pickup: mark } }, async (opId, phase) => {
      phase.attempted = true;
      const raw = await rt.beads.update(bead.id, { pickup: mark }, markingActor, context => {
        assertCurrent(rt, host);
        if (!human) requireQueen(resolveCaller(rt, host, actor.sessionId, cell.id), 'mark work ready for pickup');
        const fresh = exportedGraph(context).beads[bead.id];
        if (!fresh || fresh.updatedAt !== bead.updatedAt || briefDigest(fresh, cell.id) !== mark.briefDigest && input.ready) throw new HiveError('Work changed while marking readiness; reread before trying again.', 'conflict');
        return { assignee: fresh.assignee || '', status: fresh.status };
      });
      phase.applied = true;
      const saved = raw && normalizeIssue(raw);
      if (!saved?.updatedAt || saved.pickup?.armToken !== mark.armToken) throw new HiveError('Arming native-version receipt is unconfirmed; do not repeat this write.', 'uncertain');
      rt.metadata.mutate(d => { (d.pickupReceipts ||= {})[bead.id] = { token: mark.armToken, nativeVersion: saved.updatedAt, opId }; });
      return {};
    });
    await rt.snapshots.refresh();
    rt.pickup?.schedule();
    return { op_id: out.opId, bead_id: bead.id, pickup: pickupState(rt, host, cell, rt.snapshots.graph.beads[bead.id]) };
  });
}

async function setPickupHold(rt, host, actor, input) {
  if (typeof input.hold !== 'boolean' || input.ready !== undefined || input.profile !== undefined) throw new HiveError('Supply hold as true or false on its own.');
  const { cell } = requireBeadAccess(rt, actor, input.bead_id);
  return withLocks([ADMISSION_LOCK, `bead:${input.bead_id}`], async () => {
    await waitForWritable(rt);
    const graph = await rt.beads.loadSnapshot({ all: true });
    assertCurrent(rt, host);
    const bead = graph.beads[input.bead_id];
    if (!bead || bead.id === cell.rootBeadId) throw new HiveError('Choose a work bead.');
    if (Object.values(rt.metadata.read().operations || {}).some(o => UNSETTLED.has(o.state) && (o.beadIds?.includes(bead.id) || o.intent?.beadId === bead.id))) throw new HiveError('Reconcile the earlier Beads write before changing the hold.', 'conflict');
    const mark = { ...bead.pickup, held: input.hold };
    if (!mark.armToken) { delete mark.armed; if (!input.hold) mark.automatic = true; }
    const out = await journaled(rt, { kind: 'set-pickup', cellId: cell.id, actor: actorFor(actor.sessionId), summary: `${input.hold ? 'Hold' : 'Unhold'} pickup ${bead.id}`, beadIds: [bead.id], intent: { beadId: bead.id, pickup: mark } }, async (opId, phase) => {
      phase.attempted = true;
      const raw = await rt.beads.update(bead.id, { pickup: mark }, actorFor(actor.sessionId), context => {
        assertCurrent(rt, host);
        if (actor.sessionId !== null) requireQueen(resolveCaller(rt, host, actor.sessionId, cell.id), 'hold work');
        const fresh = exportedGraph(context).beads[bead.id];
        if (!fresh || fresh.updatedAt !== bead.updatedAt) throw new HiveError('Work changed; reread before changing its hold.', 'conflict');
      });
      phase.applied = true;
      const saved = raw && normalizeIssue(raw);
      if (!saved?.updatedAt || saved.pickup?.held !== input.hold) throw new HiveError('Hold receipt is unconfirmed; do not repeat this write.', 'uncertain');
      managedPickupReceipt(rt, bead, saved);
    });
    await rt.snapshots.refresh();
    rt.pickup?.schedule();
    return { op_id: out.opId, bead_id: bead.id };
  });
}

async function recoverPickupAttempts(rt, host) {
  const pending = Object.values(rt.metadata.read().workerLaunches || {}).filter(l => l.source === 'automatic' && RESERVED_LAUNCH_STATES.has(l.state) && !workerLaunchInFlight(l.id));
  if (!pending.length) return;
  const graph = await rt.beads.loadSnapshot({ all: true });
  assertCurrent(rt, host);
  rt.metadata.mutate(d => {
    for (const prior of pending) {
      const l = d.workerLaunches[prior.id];
      if (!l || !RESERVED_LAUNCH_STATES.has(l.state) || workerLaunchInFlight(l.id)) continue;
      const session = l.sessionId && host.sessions.get(l.sessionId);
      const bound = (d.bindings[l.cellId] || []).some(b => b.active && b.sessionId === l.sessionId && b.beadId === l.beadId && b.workerLaunchId === l.id);
      if (session && !session.archived && bound && graph.beads[l.beadId]?.assignee === actorFor(l.sessionId)) {
        l.state = 'launched';
        l.recoveredAt = Date.now();
      } else if (retryUnsubmittedPickup(d, l, graph.beads[l.beadId], 'Pickup startup confirmation is missing before host submission')) {
        continue;
      } else {
        l.state = 'uncertain';
        l.error ||= 'Pickup startup confirmation is missing; reconcile this launch before rearming';
      }
    }
  });
}

async function notifyProfileHolds(rt, host) {
  for (const prior of Object.values(rt.metadata.read().pickupHolds || {})) {
    assertCurrent(rt, host);
    const cell = rt.metadata.cell(prior.cellId);
    const bead = rt.snapshots.graph.beads[prior.beadId];
    const queen = cell?.queenSessionId;
    if (!prior.reason || !prior.cause || prior.notices?.[prior.cause] || !bead?.pickup?.armed || bead.pickup.armToken !== prior.token || !cell?.enabled || cell.snapshot || !queen || !host.sessions.get(queen) || host.sessions.get(queen).archived) continue;
    rt.metadata.mutate(d => { (d.pickupHolds[prior.beadId].notices ||= {})[prior.cause] = { state: 'sending', queen }; });
    const result = await safeDeliver(host, queen, `[Hive] Pickup is waiting on the worker catalog for ${prior.beadId}: ${prior.reason} The readiness mark has not been consumed. Hive will check again on a later pass; no rearm is needed if the same model becomes available.`, rt, { type: 'info' });
    assertCurrent(rt, host);
    rt.metadata.mutate(d => { d.pickupHolds[prior.beadId].notices[prior.cause].state = result.state; });
  }
}

async function notifyAttempts(rt, host) {
  for (const attempt of Object.values(rt.metadata.read().pickupAttempts || {})) {
    assertCurrent(rt, host);
    const launch = rt.metadata.read().workerLaunches[attempt.launchId];
    if (!launch || !ATTENTION.has(launch.state) || attempt.notice || attempt.retryPending) continue;
    const queen = rt.metadata.cell(attempt.cellId)?.queenSessionId;
    if (!queen || !host.sessions.get(queen) || host.sessions.get(queen).archived) continue;
    rt.metadata.mutate(d => { d.pickupAttempts[attempt.token].notice = { state: 'sending', queen }; });
    const result = await safeDeliver(host, queen, `[Hive] Pickup needs attention on ${attempt.beadId}, launch ${launch.id}: ${launch.error || launch.state}. Inspect hive_context and hive_reconcile_worker. Never retry automatically; reconcile before deliberately rearming.`, rt);
    assertCurrent(rt, host);
    rt.metadata.mutate(d => { d.pickupAttempts[attempt.token].notice.state = result.state; });
  }
}

// Candidates come from the cached snapshot, so a pass where nothing is
// eligible starts no Beads read. A hive with candidates is rechecked against one
// export shared across the pass until a Hive write starts or the hierarchy moves.
function sharedPickupRead(rt) {
  let held = null;
  return async () => {
    const h = rt.beads.hierarchy;
    if (held && !h?.writing && held.generation === h?.generation && typeof rt.beads.writeJobs === 'number' && held.writes === rt.beads.writeJobs) return held.graph;
    const generation = h?.generation;
    const writes = rt.beads.writeJobs;
    const graph = await rt.beads.loadSnapshot({ all: true });
    held = { graph, generation, writes };
    return graph;
  };
}

function pickupCandidates(rt, host, cell, graph, at) {
  return [...descendantIds(graph.beads, cell.rootBeadId)].map(id => graph.beads[id]).filter(b => b && (defaultPickupCandidate(rt, cell, b, graph, null, at) || pickupState(rt, host, cell, b, graph, { now: at, ignoreProfileHold: true }).eligible))
    .sort((a, b) => (a.priority ?? 9) - (b.priority ?? 9) || (a.pickup?.armedAt || 0) - (b.pickup?.armedAt || 0) || a.id.localeCompare(b.id));
}

export function createPickupDispatcher({ runtime: rt, host, now = Date.now }) {
  let running = null, timer = null, stopped = false, again = false, startedAt = -Infinity;
  const active = () => !stopped && isCurrent(rt, host);
  async function pass() {
    if (!active() || rt.metadata.error || rt.beads.status.state !== 'ready') return;
    await rt.snapshots.ensureFresh();
    if (!active() || rt.snapshots.current.error || rt.snapshots.hierarchyCurrent === false) return;
    await rt.watchdog?.run();
    if (!active()) return;
    await recoverPickupAttempts(rt, host);
    if (!active()) return;
    await notifyAttempts(rt, host);
    await notifyProfileHolds(rt, host);
    const cells = rt.metadata.cells().sort((a, b) => a.id.localeCompare(b.id));
    const cursor = rt.metadata.read().pickupRates?.cursor;
    const index = cells.findIndex(c => c.id === cursor);
    const ordered = [...cells.slice(index + 1), ...cells.slice(0, index + 1)];
    let starts = 0;
    const read = sharedPickupRead(rt);
    for (const candidate of ordered) {
      if (!active() || starts >= 2) return;
      if (rt.snapshots.current.error || rt.snapshots.hierarchyCurrent === false) return;
      const cell = rt.metadata.cell(candidate.id);
      if (cellReasons(rt, host, cell).length) continue;
      let graph = rt.snapshots.graph;
      const settled = Object.entries(rt.metadata.read().defaultPickupProblems || {}).filter(([id, problem]) => problem.cellId === cell.id && !defaultPickupCandidate(rt, cell, graph.beads[id], graph, null, now())).map(([id]) => id);
      if (settled.length) rt.metadata.mutate(d => { for (const id of settled) delete d.defaultPickupProblems?.[id]; });
      if (!pickupCandidates(rt, host, cell, graph, now()).length) continue;
      graph = await read();
      if (!active()) return;
      const beads = pickupCandidates(rt, host, cell, graph, now());
      for (let bead of beads) {
        try {
          if (!bead.pickup?.armToken) {
            const usage = capacity(rt, graph);
            if ((usage.limit && !usage.available) || launchRate(rt.metadata.read(), cell.id, now()).reason) break;
            const profile = defaultLaunchProfile(graph, bead);
            if (!profile) continue;
            await setPickup(rt, host, resolveCaller(rt, host, cell.queenSessionId, cell.id), { bead_id: bead.id, ready: true, profile }, { automatic: true, now });
            if (!active()) return;
            graph = await read();
            if (!active()) return;
            bead = graph.beads[bead.id];
            rt.metadata.mutate(d => { if (d.defaultPickupProblems) delete d.defaultPickupProblems[bead.id]; });
          }
          const authorization = { armToken: bead.pickup.armToken, profileRevision: bead.pickup.profileRevision, authorizedBy: cell.queenSessionId, queenGeneration: cell.queenGeneration || 0, observedAt: now(), profileObservedAt: Date.now() };
          const profile = await validatePickupProfile(rt, host, bead.pickup.profile);
          if (!active()) return;
          if (JSON.stringify(profile) !== JSON.stringify(bead.pickup.profile)) throw new HiveError('Worker model resolution changed; reconcile and rearm.', 'refused');
          if (rt.metadata.read().pickupHolds?.[bead.id]?.reason) rt.metadata.mutate(d => { Object.assign(d.pickupHolds[bead.id], { reason: '', cause: '' }); });
          const actor = resolveCaller(rt, host, cell.queenSessionId, cell.id);
          await spawnWorker(rt, host, actor, { bead_id: bead.id, ...profile }, { pickup: authorization, now });
          starts += 1;
          break;
        } catch (err) {
          if (!active()) return;
          rt.log(`hive: automatic pickup ${bead.id}: ${err.message}`);
          if (!bead.pickup?.armToken) {
            if (defaultPickupCandidate(rt, cell, bead, graph, null, now())) rt.metadata.mutate(d => { (d.defaultPickupProblems ||= {})[bead.id] = { cellId: cell.id, reason: err.message }; });
          } else if (err.pickupCause) {
            rt.metadata.mutate(d => {
              const holds = d.pickupHolds ||= {};
              holds[bead.id] = { ...(holds[bead.id]?.token === bead.pickup.armToken ? holds[bead.id] : {}), beadId: bead.id, cellId: cell.id, token: bead.pickup.armToken, reason: err.message, cause: err.pickupCause };
            });
          } else if (err.code !== 'busy') {
            rt.metadata.mutate(d => {
              if (!pickupConsumed(d, bead) && !err.pickupRetryScheduled) {
                const id = newId('worker');
                d.workerLaunches[id] = { id, cellId: cell.id, beadId: bead.id, armToken: bead.pickup.armToken, startupPhase: 'reserved', state: 'refused', error: err.message, source: 'automatic' };
                consumePickup(d, bead, { launchId: id, source: 'automatic' });
                if (err.pickupRetryable) retryUnsubmittedPickup(d, d.workerLaunches[id], bead, err.message);
              }
            });
          }
        }
      }
    }
    if (active()) { await notifyAttempts(rt, host); await notifyProfileHolds(rt, host); rt.changed(); }
  }
  const dispatcher = {
    run() {
      if (!active()) return Promise.resolve();
      if (running) return running;
      again = false;
      startedAt = Date.now();
      running = pass().catch(err => { if (active()) rt.log(`hive: pickup pass failed: ${err.message}`); }).finally(() => {
        running = null;
        if (again) dispatcher.schedule();
      });
      return running;
    },
    schedule() {
      if (!active()) return;
      if (running) { again = true; return; }
      if (timer) return;
      timer = setTimeout(() => { timer = null; dispatcher.run(); }, Math.max(20, startedAt + PASS_MIN_GAP_MS - Date.now()));
      timer.unref?.();
    },
    stop() { stopped = true; clearTimeout(timer); timer = null; },
  };
  return dispatcher;
}
