import { activeWorkerRestores } from './worker-restores.js';
import { buildGraph, descendantIds, GROUP_KINDS, PROPOSED_HELP } from './bead-model.js';
import { HiveError } from './ops.js';
import { liveClaimant } from './tracking.js';
import { OPEN_REVIEW_STATES } from './review-state.js';

export const WORK_LIMIT_SETTING = 'maxClaimedWork';
export const DEFAULT_WORK_LIMIT = 8;
export const ADMISSION_LOCK = 'hive:admission';
export const RESERVED_LAUNCH_STATES = new Set(['reserved', 'binding', 'claimed', 'uncertain']);
export const RETIRED_LAUNCH_STATES = new Set(['archived', 'cancelled', 'abandoned', 'refused', 'review-ended']);

export function clusterWorkRefusal(beadId) {
  return `${beadId} is a cluster. Clusters are folders: nothing is claimed, launched, reviewed or bound on them. Use a work cell inside it.`;
}

export function workLimit(rt) {
  const value = rt.host?.settings?.get?.(WORK_LIMIT_SETTING) ?? rt.settings?.get?.(WORK_LIMIT_SETTING);
  return Number.isSafeInteger(value) && value >= 0 ? value : DEFAULT_WORK_LIMIT;
}

export function hiveWorkIds(rt, graph) {
  const ids = new Set();
  for (const cell of rt.metadata.cells()) {
    if (cell.snapshot || !cell.rootBeadId) continue;
    for (const id of descendantIds(graph.beads, cell.rootBeadId)) {
      if (id !== cell.rootBeadId && graph.beads[id] && graph.beads[id].kind !== 'external' && !GROUP_KINDS.has(graph.beads[id].kind)) ids.add(id);
    }
  }
  return ids;
}

export function eligibleWorkCell(rt, graph, beadId) {
  const bead = graph.beads[beadId];
  if (!bead || bead.status === 'closed' || bead.kind === 'external' || GROUP_KINDS.has(bead.kind)) return null;
  const roots = new Map(rt.metadata.cells().map(cell => [cell.rootBeadId, cell]));
  if (roots.has(beadId)) return null;
  const seen = new Set();
  for (let cursor = bead; cursor && !seen.has(cursor.id); cursor = graph.beads[cursor.parentId]) {
    seen.add(cursor.id);
    const cell = roots.get(cursor.id);
    if (cell) return cell.snapshot ? null : cell;
  }
  return null;
}

// Core sends no completion notification for failed launches or later hook refusals.
// Expire transient admissions so those launches cannot hold capacity indefinitely.
export function helperSlots(rt, graph = rt.snapshots.graph, now = Date.now()) {
  const slots = new Map();
  const eligible = (cellId, beadId) => {
    const cell = eligibleWorkCell(rt, graph, beadId);
    return cell?.id === cellId && cell.enabled;
  };
  for (const [id, admission] of rt.spawnAdmissions || []) {
    if (now - admission.at >= 10 * 60 * 1000) rt.spawnAdmissions.delete(id);
    else if (eligible(admission.cellId, admission.beadId)) slots.set(admission.beadId, admission);
  }
  for (const [cellId, list] of Object.entries(rt.metadata.read().bindings || {})) {
    for (const b of list) {
      if (!b.active || !b.autoEnrolled || !eligible(cellId, b.beadId)) continue;
      const session = rt.host?.sessions.get(b.sessionId);
      if (session && !session.archived && session.status !== 'exited') slots.set(b.beadId, { beadId: b.beadId, cellId });
    }
  }
  return slots;
}

export function capacitySlots(rt, graph, reserve = []) {
  const scope = hiveWorkIds(rt, graph);
  const charge = (id) => id;
  const reservationActive = (sid) => {
    const session = rt.host?.sessions?.get?.(sid);
    return !session || (!session.archived && session.status !== 'exited');
  };
  const claimed = new Set([...scope].filter((id) => graph.beads[id].status === 'in_progress' && graph.beads[id].assignee && (!graph.beads[id].ownerSessionId || !rt.host?.sessions?.get || liveClaimant(rt.host, graph.beads[id].ownerSessionId))).map(charge));
  const roots = new Set(rt.metadata.cells().map((c) => c.rootBeadId));
  const counts = (id) => typeof id === 'string' && !roots.has(id) && graph.beads[id]?.kind !== 'external' && !GROUP_KINDS.has(graph.beads[id]?.kind);
  const reserved = new Set(Object.values(rt.metadata.read().workerLaunches || {})
    .filter((l) => RESERVED_LAUNCH_STATES.has(l.state) && reservationActive(l.sessionId) && counts(l.beadId)).map((l) => charge(l.beadId)));
  for (const op of Object.values(rt.metadata.read().operations)) {
    if (op.kind === 'claim' && ['pending', 'uncertain', 'partial'].includes(op.state) && counts(op.intent?.beadId)) reserved.add(charge(op.intent.beadId));
  }
  for (const binding of Object.values(rt.metadata.read().bindings || {}).flat()) {
    if (binding.active && binding.role === 'investigator' && (binding.workerLaunchId || binding.helper) && counts(binding.beadId) && graph.beads[binding.beadId]?.status !== 'closed' && liveClaimant(rt.host, binding.sessionId)) reserved.add(charge(binding.beadId));
  }
  const reviews = new Set(Object.values(rt.metadata.read().reviews || {}).filter((r) => OPEN_REVIEW_STATES.has(r.state) && reservationActive(r.reviewerSessionId) && counts(r.workBeadId)).map((r) => r.workBeadId));
  for (const id of reviews) reserved.add(id);
  for (const restore of activeWorkerRestores(rt).values()) if (counts(restore.beadId)) reserved.add(charge(restore.beadId));
  for (const id of reserve) if (counts(id)) reserved.add(charge(id));
  const helpers = helperSlots(rt, graph);
  for (const id of helpers.keys()) reserved.add(id);
  return { claimed, reserved, reviews, helpers };
}

export function capacity(rt, graph = rt.snapshots.graph, { reserve = [], breakdown = false, slots = capacitySlots(rt, graph, reserve) } = {}) {
  const { claimed, reserved, reviews, helpers } = slots;
  const used = new Set([...claimed, ...reserved]).size;
  const limit = workLimit(rt);
  const helperCount = [...helpers.keys()].filter((id) => !claimed.has(id) && !reviews.has(id)).length;
  return { limit, unlimited: limit === 0, claimed: claimed.size, reserved: [...reserved].filter((id) => !claimed.has(id)).length, used, available: limit === 0 ? null : Math.max(0, limit - used),
    ...(breakdown ? { breakdown: { claimed: claimed.size, reviews: [...reviews].filter((id) => !claimed.has(id)).length, launching: [...reserved].filter((id) => !claimed.has(id) && !reviews.has(id) && !helpers.has(id)).length, ...(helperCount ? { helpers: helperCount } : {}) } } : {}),
  };
}

export function exportedGraph({ issues, errors }) {
  if (errors?.length) throw new HiveError('The Beads export is incomplete; capacity and ownership cannot be confirmed.', 'refused');
  return buildGraph(issues);
}

export function checkAdmission(rt, graph, beadId, { sessionId, launchId = null, ownOperationId = null, review = false, revalidateCapacity = false } = {}) {
  const bead = graph.beads[beadId];
  if (!bead || bead.status === 'closed') throw new HiveError(`Bead ${beadId} is missing or closed.`, 'conflict');
  if (bead.kind === 'external') throw new HiveError(`External prerequisite ${beadId} is never claimable work. Close it when the outside prerequisite is met.`, 'refused');
  if (GROUP_KINDS.has(bead.kind)) throw new HiveError(clusterWorkRefusal(beadId), 'refused');
  if (bead.status === 'proposed' && !review) throw new HiveError(`Bead ${beadId} ${PROPOSED_HELP}`, 'refused');
  for (const launch of Object.values(rt.metadata.read().workerLaunches || {})) {
    if (launch.beadId === beadId && RESERVED_LAUNCH_STATES.has(launch.state) && launch.id !== launchId) throw new HiveError(`Bead ${beadId} is reserved by launch ${launch.id}. Reconcile that launch first.`, 'conflict');
  }
  for (const op of Object.values(rt.metadata.read().operations)) {
    if (op.id !== ownOperationId && op.kind === 'claim' && op.intent?.beadId === beadId && ['pending', 'uncertain', 'partial'].includes(op.state)) throw new HiveError(`The claim for ${beadId} is unsettled (${op.id}). Reconcile it first.`, 'uncertain');
  }
  if (!review && bead.assignee === `aw:${sessionId}` && !revalidateCapacity) return;
  if (!review && bead.assignee && bead.assignee !== `aw:${sessionId}`) throw new HiveError(`Bead ${beadId} is already claimed by ${bead.assignee}.`, 'conflict');
  if (!hiveWorkIds(rt, graph).has(beadId)) return;
  const usage = capacity(rt, graph, { reserve: [beadId] });
  if (usage.limit && usage.used > usage.limit) throw new HiveError(`Hive's global work limit is ${usage.limit}; ${usage.used} slots are claimed or reserved across all hives. Do not record this in the bead summary or next action: raise it to the queen now with hive_request_input, naming this bead, so the queen can free capacity or change Maximum active work items in Hive settings.`, 'busy');
}
