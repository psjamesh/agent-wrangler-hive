import { deliver } from './conversation.js';

// A delivery that has not settled within the grace keeps running after the
// reply. Delivering to a session can take minutes (core waits out an agent's
// context compaction before pasting). Its outcome is recorded where the human
// already sees delivery: the message's badge or the request's repair card.
// A human message, answer or dismissal replies as soon as it is saved, so the
// board can settle it at once; only an explicit delivery retry waits.
export const DELIVERY_GRACE_MS = 2000;
export const HUMAN_ACK_GRACE_MS = 0;

const PENDING = Symbol('pending');

export async function withinGrace(rt, work, { label = 'delivery', graceMs = rt?.deliveryGraceMs ?? DELIVERY_GRACE_MS } = {}) {
  let replied = false;
  const run = Promise.resolve().then(work).then(
    value => { if (replied) rt?.changed?.(); return value; },
    err => {
      if (!replied) throw err;
      rt?.log?.(`hive: ${label} failed after Hive replied: ${err?.message || err}`);
      rt?.changed?.();
      return undefined;
    },
  );
  let timer;
  const grace = new Promise(resolve => { timer = setTimeout(() => { replied = true; resolve(PENDING); }, graceMs); timer.unref?.(); });
  try {
    const out = await Promise.race([run, grace]);
    if (out !== PENDING) return { pending: false, value: out };
    return { pending: true, settled: run };
  } finally {
    clearTimeout(timer);
  }
}

export async function deliverSoon(rt, host, cellId, messageId) {
  const sent = await withinGrace(rt, () => deliver(rt, host, { cellId, messageId }).catch(err => ({ state: 'failed', error: err.message })), { label: `delivery of ${messageId}`, graceMs: humanAckGrace(rt) });
  return sent.pending ? { message_id: messageId, state: 'pending' } : sent.value;
}

export function humanAckGrace(rt) {
  return rt?.humanAckGraceMs ?? HUMAN_ACK_GRACE_MS;
}
