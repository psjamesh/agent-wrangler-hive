import { HiveError, LIMITS, text, withLock } from './ops.js';
import { requireQueen } from './access.js';
import { ADMISSION_LOCK, RESERVED_LAUNCH_STATES } from './admission.js';
import { ARCHIVE_FENCE_MS } from './archive-fence.js';
import { OPEN_REVIEW_STATES } from './review-state.js';
import { startingSession } from './tracking.js';
import { actorFor, descendantIds } from './bead-model.js';
import { newId } from './metadata-store.js';

const OPEN = new Set(['pending', 'kept']);
const DAY_MS = 86400000;
const RETAIN_MS = 7 * DAY_MS;
const MAX_KEEP_DAYS = 90;
const SETTLED_STATUSES = new Set(['idle', 'exited', 'error', 'errored', 'snoozed']);
const QUIET_WAITS = new Set(['api-error', 'api-error-blocking']);
const undelivered = r => (r.state === 'answered' && r.delivery && r.delivery.state !== 'delivered')
  || (r.state === 'resolved' && r.resolutionDelivery && r.resolutionDelivery.state !== 'delivered');
const stamp = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' ? Date.parse(value) || 0 : 0;

export const openCloseouts = (doc, cellId) => Object.values(doc.closeouts || {}).filter(c => OPEN.has(c.state) && (!cellId || c.cellId === cellId));

export function obligations(rt, host, graph, sessionId, now = Date.now()) {
  const doc = rt.metadata.read();
  const session = host?.sessions?.get?.(sessionId);
  const out = [];
  for (const cell of Object.values(doc.cells)) if (cell.queenSessionId === sessionId) out.push({ kind: 'queen', text: `it is the queen of hive ${cell.id}` });
  for (const list of Object.values(doc.bindings || {})) for (const b of list) {
    if (!b.active || b.sessionId !== sessionId) continue;
    const bead = b.beadId ? graph.beads[b.beadId] : null;
    if (b.role === 'coordinator' && (!bead || bead.status !== 'closed')) out.push({ kind: 'work', text: `it coordinates ${b.beadId || 'a hive'}` });
    else if (bead && bead.status !== 'closed') out.push({ kind: 'work', text: `it is bound to open cell ${b.beadId}` });
  }
  for (const bead of Object.values(graph.beads)) if (bead.status !== 'closed' && bead.ownerSessionId === sessionId) out.push({ kind: 'work', text: `it holds open cell ${bead.id}` });
  for (const r of Object.values(doc.reviews || {})) if (OPEN_REVIEW_STATES.has(r.state) && r.reviewerSessionId === sessionId) out.push({ kind: 'work', text: `it owes a review verdict on ${r.workBeadId}` });
  for (const l of Object.values(doc.workerLaunches || {})) if (RESERVED_LAUNCH_STATES.has(l.state) && l.sessionId === sessionId) out.push({ kind: 'work', text: `its launch for ${l.beadId} is not settled` });
  for (const r of Object.values(doc.requests || {})) {
    if (r.requesterSessionId !== sessionId) continue;
    if (r.state === 'open') out.push({ kind: 'work', text: `it awaits an answer to request ${r.id}` });
    else if (undelivered(r)) out.push({ kind: 'work', text: `the answer to its request ${r.id} has not been delivered` });
  }
  for (const w of Object.values(doc.ciWaits || {})) if (!w.acknowledgedAt && w.sessionId === sessionId) out.push({ kind: 'work', text: `it has an unacknowledged CI wait on ${w.beadId}` });
  if (startingSession(rt, sessionId, now)) out.push({ kind: 'busy', text: 'it is still starting' });
  if (session && !session.dormant && session.status && !SETTLED_STATUSES.has(session.status)) out.push({ kind: 'busy', text: session.status === 'working' ? 'it is working now' : `its status is ${session.status}` });
  if (session?.waitingReason && !QUIET_WAITS.has(session.waitingReason)) out.push({ kind: 'busy', text: `it is waiting (${session.waitingReason})` });
  if (session?.hasBackgroundShell) out.push({ kind: 'shell', text: 'it runs a background shell, which may host a live environment' });
  return out;
}

function attachedToClosed(rt, host, graph, forced) {
  const doc = rt.metadata.read();
  const queens = new Set(Object.values(doc.cells).map(c => c.queenSessionId).filter(Boolean));
  const wanted = new Map();
  for (const cell of rt.metadata.cells()) {
    if (!cell.enabled || cell.snapshot || !cell.rootBeadId || !graph.beads[cell.rootBeadId]) continue;
    const ids = descendantIds(graph.beads, cell.rootBeadId);
    const extra = new Set(forced?.cellId === cell.id ? forced.beadIds.filter(id => ids.has(id)) : []);
    const closed = id => id !== cell.rootBeadId && ids.has(id) && (extra.has(id) || graph.beads[id]?.status === 'closed');
    const add = (sessionId, beadId) => {
      const session = sessionId && host.sessions.get(sessionId);
      if (!session || session.archived || queens.has(sessionId)) return;
      const key = `${cell.id}\n${sessionId}`;
      if (!wanted.has(key)) wanted.set(key, { cellId: cell.id, sessionId, beadIds: new Set() });
      wanted.get(key).beadIds.add(beadId);
    };
    for (const b of doc.bindings?.[cell.id] || []) if (b.active && b.beadId && closed(b.beadId)) add(b.sessionId, b.beadId);
    for (const id of ids) if (closed(id) && graph.beads[id].ownerSessionId) add(graph.beads[id].ownerSessionId, id);
  }
  return wanted;
}

export function syncCloseouts(rt, host, now = Date.now(), forced = null) {
  if (!host?.sessions?.get || rt.metadata.error || !rt.snapshots?.graph) return;
  const graph = rt.snapshots.graph;
  const loadedAt = rt.snapshots.current?.loadedAt || 0;
  const wanted = attachedToClosed(rt, host, graph, forced);
  const doc = rt.metadata.read();
  const before = JSON.stringify(doc.closeouts || {});
  const next = structuredClone(doc.closeouts || {});
  for (const c of Object.values(next)) {
    if (!OPEN.has(c.state)) {
      if (now - stamp(c.resolvedAt) > RETAIN_MS) delete next[c.id];
      continue;
    }
    const session = host.sessions.get(c.sessionId);
    const want = wanted.get(`${c.cellId}\n${c.sessionId}`);
    wanted.delete(`${c.cellId}\n${c.sessionId}`);
    if (session?.archived && c.archive?.state === 'pending') {
      Object.assign(c, { state: 'archived', resolvedAt: now, resolvedBy: c.archive.by });
    } else if (session && c.archive?.state === 'pending' && now - c.archive.at >= ARCHIVE_FENCE_MS) {
      Object.assign(c.archive, { state: 'uncertain', error: 'The archive did not finish; check the session before trying again.' });
    } else if (!session || session.archived) {
      Object.assign(c, { state: 'ended', resolvedAt: now, resolvedBy: 'aw:hive-recovery', reason: session ? 'Session archived outside a closeout.' : 'Session no longer exists.' });
    } else if (want) {
      c.beadIds = [...new Set([...c.beadIds, ...want.beadIds])].sort();
    } else if (loadedAt > c.queuedAt && rt.snapshots.hierarchyCurrent !== false) {
      Object.assign(c, { state: 'cancelled', resolvedAt: now, resolvedBy: 'aw:hive-recovery', reason: 'No closed cell is attached to this session any more.' });
    }
  }
  for (const { cellId, sessionId, beadIds } of wanted.values()) {
    const id = newId('closeout');
    next[id] = { id, cellId, sessionId, beadIds: [...beadIds].sort(), queuedAt: now, state: 'pending' };
  }
  if (JSON.stringify(next) === before) return;
  rt.metadata.mutate(d => { d.closeouts = next; });
  rt.changed?.();
}

export function queueCloseouts(rt, host, cellId, beadIds) {
  try {
    syncCloseouts(rt, host, Date.now(), { cellId, beadIds });
  } catch (err) {
    rt.log?.(`hive: could not queue closeouts for ${beadIds.join(', ')}: ${err.message}`);
  }
}

export function closeoutAttention(rt, host, cell, settings, now = Date.now()) {
  const out = [];
  for (const c of openCloseouts(rt.metadata.read(), cell.id)) {
    const session = host?.sessions?.get?.(c.sessionId);
    if (!session || session.archived) continue;
    const owed = obligations(rt, host, rt.snapshots.graph, c.sessionId, now);
    let dueAt;
    if (c.state === 'kept') dueAt = owed.some(o => o.kind === 'work') ? 0 : stamp(c.keep?.reviewAt);
    else if (!owed.some(o => o.kind !== 'shell')) dueAt = Math.max(stamp(c.queuedAt), stamp(session.lastActivity), stamp(session.relaunchedAt)) + settings.untrackedMinutes * 60000;
    if (!dueAt || now < dueAt) continue;
    out.push({ closeout: c, dueAt, reminder: Math.floor((now - dueAt) / (settings.waitHours * 3600000)), owed });
  }
  return out;
}

export function closeoutContext(rt, host, cell, now = Date.now()) {
  return openCloseouts(rt.metadata.read(), cell.id).map(c => ({
    closeout_id: c.id, session_id: c.sessionId, state: c.state, bead_ids: c.beadIds, queued_at: new Date(c.queuedAt).toISOString(),
    ...(c.keep ? { keep_reason: c.keep.reason, review_at: c.keep.reviewAt } : {}),
    ...(c.archive ? { last_archive_attempt: c.archive } : {}),
    blocked_by: obligations(rt, host, rt.snapshots.graph, c.sessionId, now).map(o => o.text),
  }));
}

function reviewDate(value, now) {
  const raw = text(value, 'review_at', 40, { required: true, allowEmpty: false });
  const at = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00Z` : raw);
  if (!Number.isFinite(at)) throw new HiveError('review_at must be a date such as 2026-12-31 or an ISO time.');
  if (at <= now) throw new HiveError('review_at must be in the future.');
  if (at - now > MAX_KEEP_DAYS * DAY_MS) throw new HiveError(`review_at must be within ${MAX_KEEP_DAYS} days.`);
  return new Date(at).toISOString();
}

export async function resolveCloseout(rt, host, actor, { session_id, decision = 'archive', reason, review_at }) {
  requireQueen(actor, 'close out sessions');
  const cellId = actor.cell.id;
  const open = () => openCloseouts(rt.metadata.read(), cellId).filter(c => c.sessionId === session_id);
  if (!open().length) throw new HiveError(`Session ${session_id} has no open closeout in this hive. See attention.closeouts in hive_context.`, 'conflict');
  const input = { sessionId: session_id, who: actorFor(actor.sessionId), reason, review_at, open };
  return { session_id, ...await withLock(`closeout:${session_id}`, () => (decision === 'keep' ? keep : archive)(rt, host, input)) };
}

async function keep(rt, host, { who, reason, review_at, open }) {
  const now = Date.now();
  const why = text(reason, 'reason', LIMITS.short, { required: true, allowEmpty: false });
  const reviewAt = reviewDate(review_at, now);
  const ids = open().map(c => c.id);
  rt.metadata.mutate(d => { for (const id of ids) Object.assign(d.closeouts[id], { state: 'kept', keep: { reason: why, reviewAt, by: who, at: now } }); });
  rt.changed?.();
  return { decision: 'keep', closeout_ids: ids, review_at: reviewAt };
}

async function archive(rt, host, { sessionId, who, reason, open }) {
  const note = text(reason, 'reason', LIMITS.short) || '';
  const session = host.sessions.get(sessionId);
  if (!session) throw new HiveError(`Session ${sessionId} no longer exists; Hive will end its closeout.`, 'conflict');
  const ids = open().map(c => c.id);
  if (!session.archived) {
    const at = Date.now();
    await withLock(ADMISSION_LOCK, async () => {
      const graph = await rt.beads.loadSnapshot({ all: true });
      const owed = obligations(rt, host, graph, sessionId);
      if (owed.length) throw new HiveError(`Session ${sessionId} was not archived: ${owed.map(o => o.text).join('; ')}. Wait until it is free, or keep it with a reason and review_at if it has a genuine open obligation.`, 'refused');
      rt.metadata.mutate(d => { for (const id of ids) d.closeouts[id].archive = { state: 'pending', at, by: who }; });
    });
    const settle = (state, error) => rt.metadata.mutate(d => { for (const id of ids) if (d.closeouts[id]?.archive?.at === at) Object.assign(d.closeouts[id].archive, { state, error }); });
    let result;
    try {
      result = await host.sessions.archive(sessionId, { cascade: false });
    } catch (err) {
      const error = String(err?.message || err).slice(0, 300);
      settle('failed', error);
      throw new HiveError(`Archiving ${sessionId} failed (${error}). Its closeout and bindings stay; check the session before trying again.`, 'failed');
    }
    const refusal = result?.unpushed?.length ? `it has unpushed work: ${JSON.stringify(result.unpushed).slice(0, 300)}`
      : Array.isArray(result?.archived) && !result.archived.includes(sessionId) ? 'core did not archive it' : null;
    if (refusal) {
      settle('refused', refusal);
      throw new HiveError(`Core refused to archive ${sessionId}: ${refusal}. Its closeout and bindings stay; push or discard that work, or keep the session with a reason and review_at.`, 'refused');
    }
  }
  const now = Date.now();
  let unbound = 0;
  rt.metadata.mutate(d => {
    for (const id of ids) if (d.closeouts[id]) Object.assign(d.closeouts[id], { state: 'archived', resolvedAt: now, resolvedBy: who, ...(note ? { reason: note } : {}) }, d.closeouts[id].archive ? { archive: { ...d.closeouts[id].archive, state: 'done' } } : {});
    for (const list of Object.values(d.bindings || {})) for (const b of list) if (b.active && b.sessionId === sessionId) {
      Object.assign(b, { active: false, unboundAt: now, unboundBy: who, unboundBecause: 'Closed out' });
      unbound += 1;
    }
  });
  rt.changed?.();
  return { decision: 'archive', archived: true, closeout_ids: ids, bindings_ended: unbound };
}
