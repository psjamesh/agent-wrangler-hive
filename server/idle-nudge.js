import { awaitingQueen } from './conversation.js';
import { sessionActivity } from './work-activity.js';
import { isCurrent } from './lifetime.js';

// A queen that ends its turn with a delivered human message still unanswered
// has most likely answered only in its terminal, which the human never sees.
// Hive reminds it once per message, after a short grace so a status that lags
// the delivery does not count as the turn's end. Older messages belong to the
// watchdog's unanswered-message digest, so a backlog is never replayed here.
export const IDLE_NUDGE_GRACE_MS = 60000;
const DEFAULT_WINDOW_MS = 30 * 60000;

const deliveredAt = (m) => {
  const latest = m.delivery?.attempts?.at(-1);
  return m.delivery?.confirmedByHuman || latest?.finishedAt || latest?.at || 0;
};

export function idleNudgeCandidates(doc, cell, now, windowMs = DEFAULT_WINDOW_MS) {
  return (doc.conversation?.[cell.id] || []).filter(m => awaitingQueen(m) && !m.acknowledgedAt && !m.requestId && !m.idleNudge && !m.completionSuggestion
    && m.delivery?.state === 'delivered' && m.delivery.sessionId === cell.queenSessionId
    && deliveredAt(m) && now - deliveredAt(m) >= IDLE_NUDGE_GRACE_MS && m.at && now - m.at < windowMs);
}

export function idleNudgeText(items) {
  return [
    `[Hive] Your turn ended with ${items.length === 1 ? 'a human message' : `${items.length} human messages`} unanswered in Hive. The human cannot see your terminal, so anything you wrote only there has not reached them.`,
    ...items.map(({ message, topic }) => `- reply_to: ${message.id}${topic ? ` (topic: ${topic})` : ''}`),
    'Answer each in Hive with hive_publish reply_to <id>, or hive_request_input reply_to <id> if you need a decision. If you cannot answer yet, confirm receipt with hive_acknowledge_input. Hive will not repeat this reminder.',
  ].join('\n');
}

function queenItems(doc, host, queen, now, windowFor) {
  if (sessionActivity(host, queen) !== 'idle') return [];
  return Object.values(doc.cells || {})
    .filter(cell => cell.enabled && !cell.snapshot && cell.queenSessionId === queen)
    .flatMap(cell => idleNudgeCandidates(doc, cell, now, windowFor(cell))
      .map(message => ({ cellId: cell.id, message, topic: doc.threads?.[cell.id]?.[message.threadId]?.title || '' })));
}

// Each queen's group is chosen again just before it is sent: an earlier
// send can take seconds, and meanwhile a hive may change queen, the queen may
// start working, or the message may be answered.
export async function nudgeIdleQueens(rt, host, { deliver, now, windowFor = () => DEFAULT_WINDOW_MS }) {
  const queens = new Set(Object.values(rt.metadata.read().cells || {}).map(cell => cell.queenSessionId).filter(Boolean));
  for (const queen of queens) {
    if (!isCurrent(rt, host) || rt.metadata.error) return;
    const at = typeof now === 'function' ? now() : now;
    const items = queenItems(rt.metadata.read(), host, queen, at, windowFor);
    if (!items.length) continue;
    const mark = (patch) => rt.metadata.mutate(d => {
      for (const { cellId, message } of items) {
        const m = d.conversation?.[cellId]?.find(x => x.id === message.id);
        if (m && (!m.idleNudge || m.idleNudge.at === at)) m.idleNudge = { ...m.idleNudge, ...patch };
      }
    });
    mark({ state: 'sending', at, sessionId: queen });
    const result = await deliver(queen, idleNudgeText(items));
    mark({ ...result, finishedAt: Date.now() });
    rt.changed?.();
  }
}
