import { newId } from './metadata-store.js';

// Thread drift is reported privately to the queen through the watchdog digest.
// Events are recorded at write time and delivered once; nothing is moved,
// refused or posted because of them. Reasons carry ids only, never titles or
// text, because watchdog flags reach the board and request topics may be private.
export const DRIFT_KINDS = new Set(['missing_destination', 'cross_topic_answers', 'topic_beside_unanswered', 'request_topic_completed_elsewhere', 'repeated_report']);
const EVENT_CAP = 200;
const EVENT_TTL_MS = 7 * 86400000;
const PENDING_MS = 86400000;
const COMPLETION_WINDOW_MS = 86400000;
const REPEAT_WINDOW_MS = 86400000;
const REPEAT_MIN_TOKENS = 8;
const REPEAT_SIMILARITY = 0.9;

const stamp = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' ? Date.parse(value) || 0 : 0;
const awaiting = m => m.author === 'human' && Boolean(m.response?.required) && !m.response.answers?.length && !m.response.withdrawn && !m.response.closed;

export function appendDrift(d, cellId, event, now = Date.now()) {
  d.threadDrift ||= {};
  const list = (d.threadDrift[cellId] ||= []).filter(e => now - (e.at || 0) < EVENT_TTL_MS);
  if (event.key && list.some(e => e.key === event.key)) { d.threadDrift[cellId] = list; return null; }
  const entry = { id: newId('drift'), at: now, ...event };
  list.push(entry);
  d.threadDrift[cellId] = list.slice(-EVENT_CAP);
  return entry;
}

export function recordDrift(rt, cellId, event) {
  try {
    rt.metadata.mutate(d => { appendDrift(d, cellId, event); });
    rt.changed?.();
  } catch (err) { rt.log?.(`hive: thread drift note failed: ${err.message}`); }
}

const aboutBead = (d, cellId, m, beadId) => {
  const topic = d.threads?.[cellId]?.[m.threadId];
  return m.beadId === beadId || m.context?.beadId === beadId || topic?.beadId === beadId
    || (d.originTopics?.[beadId]?.cellId === cellId && d.originTopics[beadId].threadId === m.threadId);
};

// A session opened a topic for a cell while a human message about that same
// cell waits for an answer in another topic. Exact cell match only: ancestry
// would make every cluster-level question match.
export function noteNewTopic(d, cellId, { thread, beadId, messageId, sessionId, explicit }) {
  const ids = [...new Set([beadId, thread.beadId].filter(Boolean))];
  if (!ids.length) return false;
  const pending = (d.conversation?.[cellId] || []).filter(m => awaiting(m) && m.threadId !== thread.id && ids.some(id => aboutBead(d, cellId, m, id)));
  if (!pending.length) return false;
  return Boolean(appendDrift(d, cellId, {
    kind: 'topic_beside_unanswered', thread_id: thread.id, message_id: messageId, bead_id: ids[0], session_id: sessionId,
    explicit: Boolean(explicit), pending: pending.slice(-5).map(m => ({ message_id: m.id, thread_id: m.threadId })),
  }));
}

const tokens = text => new Set(String(text || '').toLowerCase().match(/[\p{L}\p{N}_#.-]+/gu)?.map(t => t.replace(/[.]+$/, '')).filter(Boolean) || []);
function similar(a, b) {
  if (a.size < REPEAT_MIN_TOKENS || b.size < REPEAT_MIN_TOKENS) return false;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared / (a.size + b.size - shared) >= REPEAT_SIMILARITY;
}

// The same session posting nearly the same text again about the same topic or
// cell, with no human message in that topic since: an unchanged report.
export function noteRepeat(d, cellId, m) {
  const list = d.conversation?.[cellId] || [];
  const words = tokens(m.text);
  if (words.size < REPEAT_MIN_TOKENS) return;
  for (let i = list.length - 1; i >= 0; i--) {
    const prior = list[i];
    if (prior.id === m.id) continue;
    if (m.at - (prior.at || 0) > REPEAT_WINDOW_MS) break;
    if (prior.author === 'human' && prior.threadId === m.threadId) return;
    if (prior.author !== 'session' || prior.sessionId !== m.sessionId || prior.requestId) continue;
    if (prior.threadId !== m.threadId && !(m.beadId && prior.beadId === m.beadId)) continue;
    if (!similar(words, tokens(prior.text))) continue;
    appendDrift(d, cellId, { kind: 'repeated_report', thread_id: m.threadId, message_id: m.id, bead_id: m.beadId || null, session_id: m.sessionId, earlier: { message_id: prior.id, thread_id: prior.threadId } });
    return;
  }
}

// A request topic Hive opened implicitly for a cell, whose subject then
// finished in another topic: the cell closed and its latest session message
// is elsewhere. Explicit new_topic requests and moved requests are excluded;
// a request pruned from history counts as settled.
export function noteCompletedElsewhere(d, cellId, beads, now = Date.now()) {
  const threads = Object.values(d.threads?.[cellId] || {});
  const requestTopics = threads.filter(t => t?.origin === 'request' && !t.reason && t.beadId && typeof t.requestId === 'string' && t.requestId.startsWith('hreq_'));
  if (!requestTopics.length) return;
  const list = d.conversation?.[cellId] || [];
  for (const t of requestTopics) {
    const bead = beads?.[t.beadId];
    const closedAt = stamp(bead?.closedAt);
    if (bead?.status !== 'closed' || !closedAt || now - closedAt > COMPLETION_WINDOW_MS) continue;
    const request = d.requests?.[t.requestId];
    if (request && (request.threadId !== t.id || request.state === 'open')) continue;
    const last = list.findLast(m => m.author === 'session' && m.beadId === t.beadId && !String(m.requestScopeId || '').startsWith('private:'));
    if (!last || last.threadId === t.id || last.at < (t.createdAt || 0)) continue;
    appendDrift(d, cellId, {
      key: `completed:${t.id}:${last.threadId}`, kind: 'request_topic_completed_elsewhere', thread_id: t.id, message_id: last.id, bead_id: t.beadId,
      session_id: last.sessionId || null, request_id: t.requestId, elsewhere: { thread_id: last.threadId, message_id: last.id },
    }, now);
  }
}

export function syncThreadDrift(rt, now = Date.now()) {
  const beads = rt.snapshots.graph?.beads || {};
  const doc = rt.metadata.read();
  const cells = rt.metadata.cells().filter(c => c.enabled && !c.snapshot);
  const due = cells.filter(c => Object.values(doc.threads?.[c.id] || {}).some(t => t?.origin === 'request' && t.beadId && beads[t.beadId]?.status === 'closed' && now - stamp(beads[t.beadId].closedAt) <= COMPLETION_WINDOW_MS));
  if (!due.length) return;
  const before = JSON.stringify(doc.threadDrift || {});
  const next = structuredClone(doc.threadDrift || {});
  const scratch = { ...doc, threadDrift: next };
  for (const c of due) noteCompletedElsewhere(scratch, c.id, beads, now);
  if (JSON.stringify(scratch.threadDrift) === before) return;
  rt.metadata.mutate(d => { d.threadDrift = scratch.threadDrift; });
}

const pendingText = list => list.map(p => `${p.message_id} in ${p.thread_id}`).join(', ');
function reasonFor(e, pending) {
  switch (e.kind) {
    case 'missing_destination':
      return `Thread drift: ${e.message_id} was posted without a destination; Hive ${e.started ? 'started' : 'used'} topic ${e.thread_id}. Later posts on this subject should pass thread_id or reply_to.`;
    case 'cross_topic_answers':
      return `Thread drift: a post to ${e.thread_id || 'no topic'} tried to mark human messages in other topics answered (${pendingText(e.outside)}). Hive refused it. Answer each in its own topic.`;
    case 'topic_beside_unanswered':
      return `Thread drift: ${e.message_id} opened topic ${e.thread_id} for ${e.bead_id}${e.explicit ? ' (explicit new_topic)' : ''} while human message(s) about it await an answer: ${pendingText(pending)}. Check whether it belongs in that topic.`;
    case 'request_topic_completed_elsewhere':
      return `Thread drift: request topic ${e.thread_id} for ${e.bead_id} was opened implicitly, but the work finished in topic ${e.elsewhere.thread_id} (${e.elsewhere.message_id}). Keep later subjects in one topic.`;
    case 'repeated_report':
      return `Thread drift: ${e.message_id} in ${e.thread_id} repeats ${e.earlier.message_id}${e.earlier.thread_id !== e.thread_id ? ` in ${e.earlier.thread_id}` : ''} with no human message since. Keep unchanged status on the cell.`;
    default:
      return null;
  }
}

// One flag per undelivered event. A topic_beside_unanswered note is dropped
// once every human message it named has been answered.
export function driftFlags(doc, cell, now = Date.now()) {
  const list = doc.threadDrift?.[cell.id] || [];
  const messages = doc.conversation?.[cell.id] || [];
  const out = [];
  for (const e of list) {
    if (e.notice || now - (e.at || 0) >= PENDING_MS || !DRIFT_KINDS.has(e.kind)) continue;
    let pending = e.pending;
    if (e.kind === 'topic_beside_unanswered') {
      pending = (e.pending || []).filter(p => { const m = messages.find(x => x.id === p.message_id); return m && awaiting(m); });
      if (!pending.length) continue;
    }
    const reason = reasonFor(e, pending);
    if (!reason) continue;
    const threads = [...new Set([e.thread_id, ...(pending || e.outside || []).map(p => p.thread_id), e.elsewhere?.thread_id, e.earlier?.thread_id].filter(Boolean))];
    out.push({ kind: e.kind, subject: e.id, since: e.at, reason, fields: { bead_id: e.bead_id || null, session_id: e.session_id || null, message_id: e.message_id || null, thread_id: e.thread_id || null, thread_ids: threads, drift_id: e.id } });
  }
  return out;
}

export function markDriftNotice(d, cellId, driftId, notice) {
  const e = d.threadDrift?.[cellId]?.find(x => x.id === driftId);
  if (e) e.notice = notice;
}
