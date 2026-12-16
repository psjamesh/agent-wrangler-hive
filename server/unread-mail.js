import { GROUP_KINDS } from './bead-model.js';

// Agent Wrangler keeps send_message mail to a dormant session queued and unread
// unless the human has enabled its global "wake dormant sessions" setting. Queen
// nudges and reviewer verdicts sent that way can sit unread for hours while the
// worker sleeps. host.deliver, by contrast, resumes a dormant session, so Hive
// wakes such a worker once per oldest unread message and tells it to read its
// mail. The host exposes mail metadata only (sender, time, state), never text.

export const UNREAD_MAIL_WAKE_PREFIX = '[Hive] Unread mail';

const UNREAD_SKIP_STATUSES = new Set(['exited', 'error', 'errored', 'snoozed']);

// Senders whose mail counts as Hive traffic for this hive: Hive itself, the
// queen and every session that holds, is bound to or reviews work in it.
export function hiveSenders(doc, cell, beads) {
  const out = new Set(['ext:hive']);
  if (cell.queenSessionId) out.add(cell.queenSessionId);
  for (const bead of beads) if (bead.ownerSessionId) out.add(bead.ownerSessionId);
  for (const b of doc.bindings?.[cell.id] || []) if (b.sessionId) out.add(b.sessionId);
  for (const r of Object.values(doc.reviews || {})) if (r.cellId === cell.id && r.reviewerSessionId) out.add(r.reviewerSessionId);
  return out;
}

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

export function unreadHiveMail(host, sessionId, senders) {
  if (typeof host?.mail?.list !== 'function') return null;
  let list;
  try { list = host.mail.list(sessionId) || []; } catch { return null; }
  const unread = list.filter(m => m?.state === 'unread' && m.from !== sessionId && senders.has(m.from) && Number.isFinite(m.at))
    .sort((a, b) => a.at - b.at);
  if (!unread.length) return null;
  return { count: unread.length, oldestAt: unread[0].at, oldestId: unread[0].id, from: unread[0].fromLabel || unread[0].from };
}

// A dormant session can be woken; archived, exited or snoozed ones are not.
export function wakeable(session) {
  return Boolean(session && !session.archived && session.dormant === true && !UNREAD_SKIP_STATUSES.has(session.status));
}

export function unreadMailReason({ sessionId, beadId, mail, minutes, wake }) {
  const woke = wake?.state === 'delivered' ? 'Hive woke it with a prompt to call read_mail.'
    : wake ? `Hive tried to wake it with a prompt to call read_mail (${wake.state}${wake.error ? `: ${wake.error}` : ''}).`
      : 'Hive wakes a dormant holder once per oldest unread message; a live session should already have been notified.';
  return `Session ${sessionId} on ${beadId} has ${mail.count} unread Hive message(s), the oldest from ${mail.from} ${minutes} minutes ago. ${woke} `
    + 'Your send_message does not wake a dormant session. To resume it yourself, send it a Hive delivery, which wakes it: answer one of its open requests with hive_answer_request, or, for a retained reviewer, open a new round with hive_spawn_worker(role: "review", reviewer_session_id, commit). '
    + `Otherwise ask the human with hive_request_input (session_id ${sessionId}) to open the session and tell it to call read_mail, or to turn on Agent Wrangler's "Let mail and status notices wake dormant sessions" setting.`;
}

export function wakeText({ beadId, mail }) {
  return `${UNREAD_MAIL_WAKE_PREFIX}: you have ${mail.count} unread message(s) from your hive about ${beadId}, the oldest from ${mail.from}. Call read_mail now, then continue your claimed work as those messages direct.`;
}
