import { createHash } from 'node:crypto';
import { workActivity } from './work-activity.js';
import { schedulesForCell } from './routines.js';
import { liveClaimant } from './tracking.js';
import { capacity, capacitySlots } from './admission.js';
import { needsHuman, awaitingPickup, unsettledForHuman } from './requests.js';
import { waitingProjection } from './waiting.js';
import { slimBead } from './bead-detail.js';
import { indexBeadHistory } from './bead-history.js';
import { layoutCell } from '../public/cell-layout.js';
import { stackable } from '../public/layout-base.js';
import { descendantIds } from './bead-model.js';
import { SUPPORTED_BD, attentionAt } from './beads.js';
import { archivedHere, archiveHidden, activeKids } from '../public/archive-layout.js';
import { awaitingQueen, humanConversationDoc, threadIndex, threadSummary, threadRecords, ownThreads, byRecent, inboxSlice, linkedTargets, THREAD_PAGE, INBOX_BACKLOG } from './conversation.js';
import { DRIFT_KINDS } from './thread-drift.js';
import { projectReorganise } from './reorganise.js';

const stamp = value => typeof value === 'number' && Number.isFinite(value) ? value : Date.parse(value) || 0;

export function queenResponseState(doc, cell) {
  const messages = doc.conversation?.[cell.id] || [];
  const human = messages.filter(awaitingQueen);
  const requests = Object.values(doc.requests || {}).filter(r => r.cellId === cell.id && r.audience === 'queen' && r.state === 'open');
  const ready = Object.values(cell.watchdogFlags || {}).filter(flag => flag.kind === 'idle_ready_work');
  const pending = [...human.map(m => stamp(m.at)), ...requests.map(r => stamp(r.createdAt)), ...ready.map(flag => stamp(flag.episodeAt))].filter(at => at > 0);
  const failed = delivery => delivery?.state === 'failed' && (delivery.sessionId === cell.queenSessionId || delivery.attempts?.at(-1)?.sessionId === cell.queenSessionId);
  const deliveryFailed = human.some(m => failed(m.delivery)) || requests.some(r => r.queenSessionId === cell.queenSessionId && r.queenNotification?.state === 'failed');
  return { pendingSince: pending.length ? Math.min(...pending) : null, ...(deliveryFailed ? { deliveryFailed: true } : {}) };
}

const THREAD_WINDOW = 40;
const OPERATION_WINDOW = 50;

function freeze(obj) {
  if (obj === null || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const v of Object.values(obj)) freeze(v);
  return obj;
}

export function cellBeadIds(beads, cell) {
  if (!cell?.rootBeadId || !beads[cell.rootBeadId]) return new Set();
  return descendantIds(beads, cell.rootBeadId);
}

// The newest topics, and every topic holding an unreceived message or one
// on the first page of an inbox, with the newest messages of each, every
// such message, the newest message each such topic still owes either side,
// the messages each one replies to or answers and the first
// page of each inbox. A hive that is turned off keeps its conversation and
// inbox here, so what is owed stays in reach. Older topics and messages are
// fetched on request. A topic's windowFrom is the oldest message of its
// unbroken newest run; older held messages sent along with it may sit apart
// from that run.
function projectConversation(doc, cellId) {
  doc = humanConversationDoc(doc, cellId);
  const list = doc.conversation[cellId] || [];
  const index = threadIndex(list);
  const records = threadRecords(doc, cellId);
  const human = inboxSlice(doc, cellId, 'human');
  const queen = inboxSlice(doc, cellId, 'queen');
  const requests = Object.fromEntries(Object.entries(doc.requests || {}).filter(([, r]) => r.cellId === cellId));
  const { open, pinned } = pinnedMessages(list, [...human.ids, ...queen.ids], requests, (id, k) => index.get(id)?.awaiting[k]?.newest.id);
  const all = ownThreads(records).sort(byRecent);
  const shown = all.filter((t, i) => i < THREAD_PAGE || open.has(t.id));
  const room = new Map(shown.map((t) => [t.id, THREAD_WINDOW]));
  const keep = new Set();
  const from = new Map();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    const inRun = room.get(m.threadId) > 0;
    if (inRun) from.set(m.threadId, m.id);
    if (pinned(m)) keep.add(i);
    else if (inRun) {
      room.set(m.threadId, room.get(m.threadId) - 1);
      keep.add(i);
    }
  }
  return {
    requests,
    conversationRevision: doc.conversationRevision,
    requestCounts: { human: Object.values(requests).filter(needsHuman).length, pickup: Object.values(requests).filter(awaitingPickup).length, queen: 0 },
    threads: shown.map((t) => ({ ...threadSummary(t, index.get(t.id)), windowFrom: from.get(t.id) || null })),
    messages: list.filter((m, i) => keep.has(i)),
    threadsTruncated: shown.length < all.length,
    threadsAfter: all.length > THREAD_PAGE ? { id: all[THREAD_PAGE - 1].id, lastAt: all[THREAD_PAGE - 1].lastAt } : null,
    inbox: { human, queen, enabledAt: doc.inbox?.[cellId]?.enabledAt || null, backlog: human.count + queen.count > INBOX_BACKLOG },
  };
}

// Messages every view of a hive keeps whatever its history window: the
// inboxes, open requests and the human's unanswered messages, each open
// topic's newest awaiting message, and what those quote.
function pinnedMessages(list, inboxIds, requests, newest) {
  const listed = new Set([...inboxIds, ...Object.values(requests).filter(r => r.state === 'open' || unsettledForHuman(r)).map(r => r.messageId)]);
  const unanswered = (m) => m.author === 'human' && !m.acknowledgedAt;
  const open = new Set(list.filter((m) => unanswered(m) || listed.has(m.id)).map((m) => m.threadId));
  const first = new Set([...listed, ...[...open].flatMap((id) => ['human', 'queen'].map((k) => newest(id, k))).filter(Boolean)]);
  const quoted = new Set(list.filter((m) => first.has(m.id)).flatMap(linkedTargets));
  return { open, pinned: (m) => unanswered(m) || first.has(m.id) || quoted.has(m.id) };
}

// What the browser half reads from the board graph. Built only when the
// snapshot or metadata changed; never runs bd.
export function projectForGraph({ runtime, snapshot }) {
  const doc = runtime.metadata.read();
  const { beads, edges } = snapshot.graph;
  const status = runtime.beads.status;
  const cells = {};
  const included = new Set();
  for (const cell of Object.values(doc.cells)) {
    const viewable = cell.enabled || Boolean(cell.retired);
    const ids = viewable ? cellBeadIds(beads, cell) : new Set();
    for (const id of ids) included.add(id);
    let geometry = null, layoutWarning;
    if (viewable && beads[cell.rootBeadId]) {
      const options = {
        kids: activeKids(beads, archiveHidden({ beads, rootId: cell.rootBeadId, archived: doc.archived })),
        rootId: cell.rootBeadId, saved: doc.beadLayout[cell.id] || {}, aspect: doc.arrangeAspect[cell.id], style: cell.layoutStyle,
        yieldIds: new Set(Object.values(beads).filter(stackable).map((b) => b.id)),
      };
      try {
        geometry = layoutCell(options);
      } catch (err) {
        layoutWarning = `Layout fallback for ${cell.id}: ${err.message}`;
        runtime.log?.(`hive: ${layoutWarning}`);
        geometry = layoutCell({ ...options, fallback: true });
      }
    }
    cells[cell.id] = {
      ...cell,
      ...(cell.watchdogFlags ? { watchdogFlags: Object.fromEntries(Object.entries(cell.watchdogFlags).filter(([, flag]) => !DRIFT_KINDS.has(flag?.kind))) } : {}),
      beadCount: ids.size,
      schedules: schedulesForCell(runtime, cell.id),
      queenResponse: queenResponseState(doc, cell),
      ...waitingProjection(runtime, cell, ids),
      regionAttachments: geometry?.attachments || {},
      detachedWorkstreams: geometry?.detachedHeads || [],
      bindings: (doc.bindings[cell.id] || []).filter((b) => b.active && (!runtime.host?.sessions?.get || liveClaimant(runtime.host, b.sessionId))),
      beadLayout: doc.beadLayout[cell.id] || {},
      ...(layoutWarning ? { layoutWarning } : {}),
      arrangeAspect: doc.arrangeAspect[cell.id] ?? null,
      workstreamColours: doc.workstreamColours?.[cell.id] || {},
      workstreamShades: doc.workstreamShades?.[cell.id] || {},
      reorganise: projectReorganise(doc, cell.id),
      archived: cell.rootBeadId ? archivedHere({ beads, rootId: cell.rootBeadId, archived: doc.archived }) : {},
      restoreNotices: Array.isArray(doc.restoreNotices[cell.id]) ? doc.restoreNotices[cell.id] : [],
      ...(viewable || !cell.snapshot ? projectConversation(doc, cell.id) : { threads: [], messages: [], threadsTruncated: false, threadsAfter: null, inbox: null }),
    };
  }
  const roots = new Set(Object.values(cells).map((c) => c.rootBeadId));
  const slots = capacitySlots(runtime, snapshot.graph);
  const occupied = new Set([...slots.claimed, ...slots.reserved]);
  const cellRoots = new Map(Object.values(cells).filter(c => !c.snapshot).map(c => [c.rootBeadId, c.id]));
  for (const cell of Object.values(cells)) cell.occupiedCount = 0;
  let outside = 0;
  for (const id of occupied) {
    let bead = beads[slots.helpers.get(id)?.beadId || id];
    const seen = new Set();
    let cellId = slots.helpers.get(id)?.cellId;
    while (bead && !seen.has(bead.id)) {
      seen.add(bead.id);
      cellId = cellRoots.get(bead.id);
      if (cellId) break;
      bead = beads[bead.parentId];
    }
    if (cellId) cells[cellId].occupiedCount += 1;
    else outside += 1;
  }
  for (const cell of Object.values(cells)) {
    cell.workActivity = [];
    cell.workingCount = 0;
    cell.heldCount = 0;
  }
  for (const item of workActivity(runtime, snapshot.graph, slots)) {
    const cell = cells[item.cellId];
    if (!cell) continue;
    cell.workActivity.push(item);
    if (item.occupiesCapacity) cell[item.working || item.job ? 'workingCount' : 'heldCount'] += 1;
  }
  const visibleBeads = {};
  const historyIndex = indexBeadHistory(doc);
  for (const id of included) visibleBeads[id] = { ...slimBead(runtime, snapshot.graph, id, { root: roots.has(id), historyRecords: historyIndex.get(id) || {} }), occupiesCapacity: occupied.has(id) };
  const visibleEdges = edges.filter((e) => included.has(e.dependent) || included.has(e.prerequisite));
  // Only cell creation is the human's to settle (it can leave a task with no
  // cell). Every other unfinished write is settled by Hive or the cell's
  // agents and stays out of the work view; its record remains in the journal.
  const operations = Object.values(doc.operations)
    .filter((op) => op.kind === 'cell-create' && ['pending', 'uncertain', 'partial'].includes(op.state))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, OPERATION_WINDOW);
  const launches = Object.values(doc.launches)
    .filter((l) => !['launched', 'dismissed', 'abandoned'].includes(l.state))
    .slice(-OPERATION_WINDOW);
  return freeze({
    backend: {
      state: status.state,
      version: status.version,
      executable: status.executable,
      detail: status.detail,
      warning: status.warning || '',
      migration: status.migration || null,
      checkedAt: status.checkedAt,
      since: status.since || null,
      attentionAt: attentionAt(status),
      supported: SUPPORTED_BD.label,
      workspaceDir: runtime.paths.beadsWorkspace,
      snapshotError: snapshot.error,
      snapshotComplete: Boolean(snapshot.loadedAt && !snapshot.error),
      snapshotBeadIds: snapshot.loadedAt && !snapshot.error ? Object.keys(beads) : null,
      loadedAt: snapshot.loadedAt,
    },
    metadataError: runtime.metadata.error,
    requestCount: Object.values(doc.requests || {}).filter(needsHuman).length,
    revision: snapshot.revision,
    metaVersion: runtime.metadata.version,
    metaEpoch: runtime.metadata.epoch,
    cells,
    capacity: { ...capacity(runtime, snapshot.graph, { breakdown: true, slots }), outside },
    beads: visibleBeads,
    edges: visibleEdges,
    operations,
    launches,
  });
}

const DETAIL_FIELDS = ['messages', 'requests'];
const CONVERSATION_FIELDS = ['threads', 'threadsAfter', 'threadsTruncated', 'inbox', 'requestCounts', 'topicRelations'];
const requestMark = (r) => ({
  id: r.id, cellId: r.cellId, threadId: r.threadId, messageId: r.messageId, state: r.state,
  ...(r.answer ? { answer: { author: r.answer.author } } : {}),
  ...(r.resolution ? { resolution: { reason: r.resolution.reason } } : {}),
  ...(r.delivery ? { delivery: { state: r.delivery.state, attempts: r.delivery.attempts?.length ? [{ id: r.delivery.attempts.at(-1).id }] : [] } } : {}),
});

// The overview's form of one hive: what the map, badges, notifications and
// global inbox read, without the conversation history. Topic summaries and
// the messages projectConversation pins stay, with their requests and every
// request that needs the human; every other request keeps the state a
// pending action card settles on. detailKey names the full messages and
// requests, which the open hive reads through hive-cell-detail.
// conversationKey names the rest of what the conversation view reads, so
// the browser can tell when to redraw without serialising the conversation.
export function compactCell(cell) {
  if (!Array.isArray(cell.messages)) return { cell, detail: null };
  const detail = Object.fromEntries(DETAIL_FIELDS.map((k) => [k, cell[k]]));
  const key = createHash('sha256').update(JSON.stringify(detail)).digest('hex').slice(0, 24);
  const conversationKey = createHash('sha256').update(JSON.stringify(CONVERSATION_FIELDS.map((k) => cell[k] ?? null))).digest('hex').slice(0, 24);
  const topics = new Map((cell.threads || []).map((t) => [t.id, t]));
  const { pinned } = pinnedMessages(cell.messages, [...(cell.inbox?.human?.ids || []), ...(cell.inbox?.queen?.ids || [])], cell.requests || {}, (id, k) => topics.get(id)?.awaiting?.[k]?.newest.id);
  const messages = cell.messages.filter(pinned);
  const shown = new Set(messages.map((m) => m.id));
  const all = Object.entries(cell.requests || {});
  const kept = ([, r]) => unsettledForHuman(r) || shown.has(r.messageId);
  const requests = Object.fromEntries(all.filter(kept));
  const requestMarks = Object.fromEntries(all.filter((e) => !kept(e)).map(([id, r]) => [id, requestMark(r)]));
  return {
    cell: { ...cell, messages, requests, requestMarks, requestTotal: all.length, detailKey: key, conversationKey },
    detail: { key, ...detail },
  };
}

export function compactForBoard(full) {
  const cells = {};
  const details = new Map();
  for (const [id, cell] of Object.entries(full.cells || {})) {
    const out = compactCell(cell);
    cells[id] = out.cell;
    if (out.detail) details.set(id, out.detail);
  }
  return { graph: { ...full, cells }, details };
}
