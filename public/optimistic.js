// What the human has just sent is shown at once, laid over the board's copy
// until the graph or the open hive's detail carries it. An answer or
// dismissal turns its request answered or resolved, which also takes its
// notification down; a topic message joins its topic as sending. Each entry
// goes when the server's copy shows it, or when its send fails and is rolled
// back. An entry the server never confirms lapses after LIFETIME_MS.

export const LIFETIME_MS = 10 * 60 * 1000;
const MATCH_SKEW_MS = 60 * 1000;

function serverRequest(cell, id) {
  return cell?.requests?.[id] || cell?.requestMarks?.[id] || null;
}

function settledRequest(cell, entry) {
  const r = serverRequest(cell, entry.requestId);
  if (!r) return false;
  if (entry.kind === 'dismiss') return r.state === 'resolved';
  const full = cell.requests?.[entry.requestId];
  return Boolean(full && full.state !== 'open' && full.answer?.at);
}

function answeredFrom(base, entry) {
  if (entry.kind === 'dismiss') {
    return { ...base, state: 'resolved', resolution: { reason: 'dismissed', by: 'human', at: entry.at }, optimistic: entry.saved ? 'saved' : 'sending' };
  }
  return {
    ...base,
    state: 'answered',
    answer: { ...(base.answer || {}), ...entry.answer },
    delivery: base.state === 'open' || !base.delivery ? { state: 'pending', attempts: [] } : base.delivery,
    optimistic: entry.saved ? 'saved' : 'sending',
  };
}

export function answerFields(r, extra = {}) {
  if (Array.isArray(extra.answers)) {
    return {
      answers: (r.questions || []).map((q, i) => ({ questionId: q.id, optionId: extra.answers[i]?.option_id || null, text: extra.answers[i]?.text?.trim() || null })),
    };
  }
  return { optionId: extra.option_id || null, text: extra.text?.trim() || null };
}

export function createOptimistic({ now = () => Date.now(), onChange = () => {} } = {}) {
  const requests = new Map();
  const messages = new Map();
  const consumed = new Set();
  let version = 0, seq = 0;
  const changed = (detail) => { version += 1; onChange(detail); };

  const lapse = (map) => {
    for (const [id, e] of map) if (now() - e.at > LIFETIME_MS) map.delete(id);
  };

  function overlayCell(cell, cellId) {
    let out = cell;
    const touched = { requests: null, humanCount: 0 };
    for (const [id, e] of requests) {
      if (e.cellId !== cellId) continue;
      if (settledRequest(cell, e)) { requests.delete(id); continue; }
      const base = cell.requests?.[id];
      if (!base) continue;
      touched.requests ||= { ...cell.requests };
      touched.requests[id] = answeredFrom(base, e);
      if (base.state === 'open') touched.humanCount += 1;
    }
    if (touched.requests) {
      out = { ...out, requests: touched.requests };
      if (out.requestCounts) out.requestCounts = { ...out.requestCounts, human: Math.max(0, (out.requestCounts.human || 0) - touched.humanCount) };
    }
    const local = [];
    const list = cell.messages || [];
    for (const [id, e] of messages) {
      if (e.cellId !== cellId) continue;
      const same = (m) => m.author === 'human' && m.threadId === e.threadId && m.text === e.text && (m.replyTo || null) === e.replyTo;
      e.baseline ||= new Set(list.filter(same).map((m) => m.id));
      const match = list.find((m) => !consumed.has(m.id) && (m.id === e.messageId
        || (!e.messageId && same(m) && !e.baseline.has(m.id) && m.at >= e.at - MATCH_SKEW_MS)));
      if (match) { consumed.add(match.id); messages.delete(id); continue; }
      const n = Math.max(0, ...list.filter((m) => m.threadId === e.threadId).map((m) => m.n || 0), ...local.filter((m) => m.threadId === e.threadId).map((m) => m.n)) + 1;
      local.push({ id, cellId, author: 'human', text: e.text, replyTo: e.replyTo, threadId: e.threadId, at: e.at, n, attachments: [], local: e.saved ? 'saved' : 'sending' });
    }
    if (local.length) out = { ...out, messages: [...list, ...local] };
    if (out !== cell) out = { ...out, optimisticKey: version };
    return out;
  }

  return {
    version: () => version,
    empty: () => !requests.size && !messages.size,
    answer(r, extra) {
      requests.set(r.id, { requestId: r.id, cellId: r.cellId, kind: 'answer', answer: { ...answerFields(r, extra), author: 'human', at: null }, at: now(), saved: false });
      changed({ requestId: r.id });
    },
    dismiss(r) {
      requests.set(r.id, { requestId: r.id, cellId: r.cellId, kind: 'dismiss', at: now(), saved: false });
      changed({ requestId: r.id });
    },
    requestSaved(id) {
      const e = requests.get(id);
      if (e && !e.saved) { e.saved = true; changed({ requestId: id }); }
    },
    rollbackRequest(id) {
      if (requests.delete(id)) changed({ requestId: id, rolledBack: true });
    },
    pendingRequest: (id) => requests.get(id) || null,
    message({ cellId, threadId, text, replyTo = null }) {
      const id = `local_${now().toString(36)}_${(seq += 1)}`;
      messages.set(id, { cellId, threadId, text, replyTo: replyTo || null, at: now(), messageId: null, saved: false, baseline: null });
      changed({ messageId: id });
      return id;
    },
    messageSaved(localId, messageId) {
      const e = messages.get(localId);
      if (!e) return;
      e.saved = true;
      if (messageId) e.messageId = messageId;
      changed({ messageId: localId });
    },
    rollbackMessage(localId) {
      if (messages.delete(localId)) changed({ messageId: localId, rolledBack: true });
      if (!messages.size) consumed.clear();
    },
    apply(hive) {
      if (!hive?.cells || (!requests.size && !messages.size)) return hive;
      lapse(requests); lapse(messages);
      if (!messages.size) consumed.clear();
      const ids = new Set([...[...requests.values()].map((e) => e.cellId), ...[...messages.values()].map((e) => e.cellId)]);
      let cells = null;
      for (const cellId of ids) {
        const cell = hive.cells[cellId];
        if (!cell) continue;
        const next = overlayCell(cell, cellId);
        if (next !== cell) (cells ||= { ...hive.cells })[cellId] = next;
      }
      return cells ? { ...hive, cells } : hive;
    },
  };
}
