import { awaitingQueen } from './conversation.js';
import { sessionActivity } from './work-activity.js';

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
    && deliveredAt(m) && now - deliveredAt(m) >= IDLE_NUDGE_GRACE_MS && now - deliveredAt(m) < windowMs);
}

export function idleNudgeText(items) {
  return [
    `[Hive] Your turn ended with ${items.length === 1 ? 'a human message' : `${items.length} human messages`} unanswered in Hive. The human cannot see your terminal, so anything you wrote only there has not reached them.`,
    ...items.map(({ message, topic }) => `- reply_to: ${message.id}${topic ? ` (topic: ${topic})` : ''}`),
    'Answer each in Hive with hive_publish reply_to <id>, or hive_request_input reply_to <id> if you need a decision. If you cannot answer yet, confirm receipt with hive_acknowledge_input. Hive will not repeat this reminder.',
  ].join('\n');
}

export async function nudgeIdleQueens(rt, host, { deliver, now, windowFor = () => DEFAULT_WINDOW_MS }) {
  const doc = rt.metadata.read();
  const groups = new Map();
  for (const cell of Object.values(doc.cells || {})) {
    const queen = cell.queenSessionId;
    if (!cell.enabled || cell.snapshot || !queen || sessionActivity(host, queen) !== 'idle') continue;
    for (const message of idleNudgeCandidates(doc, cell, now, windowFor(cell))) {
      if (!groups.has(queen)) groups.set(queen, []);
      groups.get(queen).push({ cellId: cell.id, message, topic: doc.threads?.[cell.id]?.[message.threadId]?.title || '' });
    }
  }
  for (const [queen, items] of groups) {
    const at = now;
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
