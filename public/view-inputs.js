import { queenNeedsAttention, queenNotResponding, queenStopped, queenSuspended } from './model.js';
import { cellWaitingItems } from './waiting-model.js';
import { awaitingPickup } from './request-state.js';
import { closedKey } from './workstream-view.js';
import { digest } from './input-digest.js';
import { viewKey as reorgViewKey, formKey as reorgKey } from './reorganise-view.js';

const names = graph => (graph?.sessions || []).map(s => [s.sessionId, s.name, s.label, s.lastLabel, s.status, Boolean(s.hasBackgroundShell), s.archived, s.dormant, Boolean(s.exitOutput)]);
const beadNames = hive => Object.values(hive.beads).map(b => [b.id, b.title, b.parentId, b.status, b.outcome, b.reviewState]);
const cellNames = ctx => [Object.values(ctx.hive.cells || {}).map(c => [c.id, c.rootBeadId, c.taskId]), (ctx.graph?.tasks?.tasks || []).map(t => [t.id, t.name])];

// The open hive's messages and requests are named by the server's detailKey
// and the detail copy laid over them; the rest of its conversation by
// conversationKey. A cell without those keys is digested in full instead.
function conversationContent(cell, thread) {
  if (cell.detailKey && cell.conversationKey) return [cell.detailKey, cell.detailShown ?? null, cell.conversationKey, cell.optimisticKey ?? null];
  return digest([
    thread ? cell.messages.filter(m => m.threadId === thread) : cell.messages,
    thread ? cell.threads?.find(t => t.id === thread) : cell.threads,
    thread ? null : [cell.threadsAfter, cell.threadsTruncated],
    cell.inbox, cell.requests, cell.requestCounts, cell.topicRelations,
  ]);
}

export function conversationInputs(ctx, cell) {
  const thread = ctx.ui.openThread?.(cell.id);
  return digest([
    ctx.ui.searchQuery?.(), cell.id, cell.enabled, cell.retired, cell.queenSessionId, cell.rootBeadId, cell.conversationRevision, thread ?? null,
    conversationContent(cell, thread), Boolean(cell.detailLoading),
    ctx.hive.metaEpoch, beadNames(ctx.hive), cellNames(ctx), names(ctx.graph), queenNeedsAttention(ctx.graph, cell), queenNotResponding(ctx.graph, cell), queenStopped(ctx.graph, cell), queenSuspended(ctx.graph, cell), ctx.uiVersion, ctx.ui.selectedBeadId?.(), ctx.ui.topicAboutFor?.(cell.id),
    ['hive-send', 'hive-thread-history', 'hive-thread-list', 'hive-inbox', 'hive-thread-rename', 'hive-ack', 'hive-ack-undo', 'hive-withdraw', 'hive-withdraw-undo', 'hive-deliver', 'hive-request-answer', 'hive-request-dismiss', 'hive-request-retry'].map(ctx.busy),
  ]);
}

export function mapInputs(ctx, cell) {
  const { hive, ui } = ctx;
  return digest([
    cell ? [cell.id, cell.rootBeadId, cell.beadLayout, cell.arrangeAspect, cell.layoutStyle, cell.archived,
      cell.layoutWarning, cell.bindings, cell.snapshot, cell.workstreamColours, cell.workstreamShades, Boolean(ui.form(closedKey(cell.id)))] : Object.values(hive.cells).map(c => [c.id, c.taskId, c.enabled, c.retired, c.rootBeadId, c.queenSessionId, c.bindings,
      c.position, c.snapshot, c.inbox?.human?.count, c.inbox?.queen?.count, c.requestCounts?.human, c.requestCounts?.pickup, Object.values(c.requests || {}).filter(awaitingPickup).map(r => [r.id, r.requesterSessionId]), c.launch, c.occupiedCount, c.workingCount, c.heldCount, c.workActivity, cellWaitingItems(ctx, c), queenNeedsAttention(ctx.graph, c), queenNotResponding(ctx.graph, c), queenStopped(ctx.graph, c)]),
    Object.values(hive.beads).map(b => [b.id, b.parentId, b.title, b.kind, b.status, b.ownerSessionId,
      b.occupiesCapacity, b.createdAt, b.pickup?.state, b.pickup?.armToken, b.pickup?.reason, b.outcome, b.assignee, b.untracked, b.waitingFor, b.reviewState, b.reviewStale?.text, b.reviewWorking, b.closeReason, b.closedReason, cell ? null : b.goal]),
    cell ? cellWaitingItems(ctx, cell) : null,
    hive.edges, cell ? null : hive.launches, hive.backend?.snapshotComplete, hive.backend?.snapshotError, hive.backend?.snapshotBeadIds,
    (ctx.graph?.sessions || []).map(s => [s.sessionId, s.status, Boolean(s.hasBackgroundShell), s.dormant, s.exitOutput ? true : false, s.archived, s.name, s.label, s.lastLabel]),
    ctx.graph?.tasks, cell ? ui.selectedBeadId() : ui.highlightedCell?.(), ui.placements(),
    cell ? ui.hideDoneForHive(cell.id) : null, cell ? [...ui.detachedRegions(cell.id)] : null,
    ui.showRetired?.(), ui.form('mapSearchReveal'), ui.form('wsMenu'), ui.form('key'), ctx.busy('hive-bead-move'),
    cell ? [cell.reorganise, reorgViewKey(cell, ui.form(reorgKey(cell.id))), ui.reorgDetailsOpen?.() === true,['hive-reorg-apply', 'hive-reorg-revise', 'hive-reorg-cancel', 'hive-reorg-start'].map(ctx.busy)] : null,
  ], { skipKey: key => key === 'stateCheckedAt' });
}
