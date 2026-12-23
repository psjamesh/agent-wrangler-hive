import { GROUP_KINDS } from './bead-model.js';
import { OPEN_REVIEW_STATES } from './review-state.js';

// Agent Wrangler keeps send_message mail to a dormant session queued and unread
// unless the human has enabled its global "Let mail and status notices wake
// dormant sessions" setting. Queen nudges and reviewer verdicts sent that way
// can sit unread for hours while the worker sleeps. host.deliver, by contrast,
// resumes a dormant session, so Hive wakes such a worker once per oldest unread
// message and tells it to read its mail. The host exposes mail metadata only
// (sender, time, state), never text, so nothing ties a message to one cell.

export const UNREAD_MAIL_WAKE_PREFIX = '[Hive] Unread mail';
// A reviewer or helper often mails its result just after its binding ends.
const PARTICIPATION_GRACE_MS = 10 * 60000;
const UNAVAILABLE_STATUSES = new Set(['exited', 'error', 'errored', 'snoozed']);
const stamp = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' ? Date.parse(value) || 0 : 0;

// Who counted as a participant in this hive, and when: Hive itself, the queen
// and current claim holders always; bound sessions and reviewers only from
// their binding or review until shortly after it ended. Mail counts as Hive
// mail only when its sender was a participant at the time it was sent.
export function hiveParticipation(doc, cell, beads) {
  const windows = new Map();
  const open = (sid, from = 0, to = Infinity) => {
    if (!sid) return;
    if (!windows.has(sid)) windows.set(sid, []);
    windows.get(sid).push([from, to]);
  };
  open('ext:hive');
  open(cell.queenSessionId);
  for (const bead of beads) if (bead?.ownerSessionId && bead.status !== 'closed') open(bead.ownerSessionId);
  // Bindings are stored with their start time in `at`; one without a start
  // time is not counted, so old unrelated mail never qualifies retroactively.
  for (const b of doc.bindings?.[cell.id] || []) {
    const from = stamp(b.at);
    if (!from) continue;
    open(b.sessionId, from, b.active ? Infinity : (stamp(b.unboundAt) || from) + PARTICIPATION_GRACE_MS);
  }
  for (const r of Object.values(doc.reviews || {})) {
    if (r.cellId !== cell.id || !r.reviewerSessionId) continue;
    const from = stamp(r.createdAt) || 0;
    open(r.reviewerSessionId, from, OPEN_REVIEW_STATES.has(r.state) ? Infinity : (stamp(r.completedAt) || stamp(r.updatedAt) || from) + PARTICIPATION_GRACE_MS);
  }
  return windows;
}

const participated = (windows, sid, at) => (windows.get(sid) || []).some(([from, to]) => at >= from && at <= to);

// Sessions working on open cells in this hive: claim holders and active
// bindings, each with the first open cell it works on.
export function hiveRecipients(doc, cell, open) {
  const out = new Map();
  for (const bead of open) {
    if (GROUP_KINDS.has(bead.kind) || !bead.ownerSessionId || out.has(bead.ownerSessionId)) continue;
    out.set(bead.ownerSessionId, bead.id);
  }
  const openIds = new Set(open.map(b => b.id));
  for (const b of doc.bindings?.[cell.id] || []) {
    if (b.active && b.sessionId && openIds.has(b.beadId) && !out.has(b.sessionId)) out.set(b.sessionId, b.beadId);
  }
  return out;
}

function unreadList(host, sessionId) {
  if (typeof host?.mail?.list !== 'function') return null;
  try { return (host.mail.list(sessionId) || []).filter(m => m?.state === 'unread'); } catch { return null; }
}

export function unreadHiveMail(host, sessionId, windows) {
  const unread = (unreadList(host, sessionId) || [])
    .filter(m => m.from !== sessionId && m.type !== 'info' && Number.isFinite(m.at) && participated(windows, m.from, m.at))
    .sort((a, b) => a.at - b.at);
  if (!unread.length) return null;
  return { count: unread.length, oldestAt: unread[0].at, oldestId: unread[0].id, from: unread[0].fromLabel || unread[0].from };
}

// Wake receipts are kept per session and message id: cell.mailWakes[sid][mailId].
export const wakeReceipt = (cell, sessionId, mailId) => cell?.mailWakes?.[sessionId]?.[mailId] || null;

// True while that message is still unread; null when the host cannot say.
export function stillUnread(host, sessionId, mailId) {
  const list = unreadList(host, sessionId);
  return list ? list.some(m => m.id === mailId) : null;
}

// A dormant session can be woken. Core projects a snoozed card as status
// 'idle' with snoozedUntil set, and host.deliver would clear that snooze, so
// snoozed, archived and exited sessions are never woken.
export function wakeable(session) {
  return Boolean(session && !session.archived && session.dormant === true && !session.snoozedUntil && !session.snooze && !UNAVAILABLE_STATUSES.has(session.status));
}

// Unread Hive mail older than the threshold for each session working on an
// open cell of this hive, with that session's projection.
export function unreadMailCandidates(rt, host, cell, { doc, beads, open, minutes, now }) {
  const windows = hiveParticipation(doc, cell, beads);
  const out = [];
  for (const [sid, beadId] of hiveRecipients(doc, cell, open)) {
    const session = host?.sessions?.get?.(sid);
    if (!session || session.archived || (!session.dormant && session.status === 'working')) continue;
    const mail = unreadHiveMail(host, sid, windows);
    if (!mail || now - mail.oldestAt < minutes * 60000) continue;
    out.push({ sessionId: sid, beadId, session, mail });
  }
  return out;
}

function wakeOutcome(wake) {
  if (!wake) return 'Hive wakes a dormant holder once per oldest unread message; a live session should already have been notified.';
  if (wake.state === 'delivered') return 'Hive woke it with a prompt to call read_mail.';
  if (wake.state === 'sending') return 'Hive\'s wake attempt was interrupted before its result was recorded, so whether it arrived is unconfirmed; Hive will not repeat it for this message.';
  return `Hive tried to wake it with a prompt to call read_mail (${wake.state}${wake.error ? `: ${wake.error}` : ''}).`;
}

export function unreadMailReason({ sessionId, beadId, mail, minutes, wake }) {
  return `Session ${sessionId}, working on ${beadId}, has ${mail.count} unread message(s) from this hive's participants, the oldest from ${mail.from} ${minutes} minutes ago. ${wakeOutcome(wake)} `
    + 'Unless the human has turned on Agent Wrangler\'s "Let mail and status notices wake dormant sessions" setting, your send_message stays queued for a dormant session. To resume it yourself, send it a Hive delivery, which wakes it: answer one of its open requests with hive_answer_request, or, for a retained reviewer, open a new round with hive_spawn_worker(role: "review", reviewer_session_id, commit). '
    + `Otherwise ask the human with hive_request_input (session_id ${sessionId}) to open the session and tell it to call read_mail, or to turn on that setting.`;
}

export function wakeText({ beadId, mail }) {
  return `${UNREAD_MAIL_WAKE_PREFIX}: you have ${mail.count} unread message(s) from your hive's participants, the oldest from ${mail.from}. Call read_mail now, then continue your work on ${beadId} as those messages direct.`;
}
