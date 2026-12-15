// The board graph carries each hive in compact form (see compactCell on the
// server). The open hive's full conversation is read with hive-cell-detail
// and laid over its compact form. A copy older than the graph's detailKey
// stays in use, overlaid with the graph's newer messages, requests and
// topics, until the current copy arrives.

const RETRY_MS = 5000;

const byId = (list) => new Map(list.map((x) => [x.id, x]));

export function overlayDetail(cell, got) {
  if (!got) return { ...cell, threads: (cell.threads || []).filter((t) => !t.slim), detailLoading: true };
  const fields = { messages: got.messages, threads: got.threads, requests: got.requests, threadsTruncated: got.threadsTruncated, threadsAfter: got.threadsAfter };
  if (got.key === cell.detailKey) return { ...cell, ...fields };
  const fresh = byId(cell.messages || []);
  const known = new Set(got.messages.map((m) => m.id));
  const messages = [...got.messages.map((m) => fresh.get(m.id) || m), ...(cell.messages || []).filter((m) => !known.has(m.id))];
  const full = (cell.threads || []).filter((t) => !t.slim);
  const freshTopics = byId(full);
  const knownTopics = new Set(got.threads.map((t) => t.id));
  const threads = [...full.filter((t) => !knownTopics.has(t.id)), ...got.threads.map((t) => freshTopics.get(t.id) || t)];
  const requests = { ...got.requests, ...cell.requests };
  return { ...cell, ...fields, messages, threads, requests };
}

export function createCellDetails({ send, onChange, now = () => Date.now() }) {
  const held = new Map();
  const inflight = new Map();
  const asked = new Map();
  let version = 0;
  let memo = null;

  const request = (cellId, want, epoch) => {
    if (inflight.has(cellId)) return;
    const last = asked.get(cellId);
    if (last && last.key === want && last.epoch === epoch && (last.ok || now() - last.at < RETRY_MS)) return;
    asked.set(cellId, { key: want, epoch, at: now(), ok: false });
    inflight.set(cellId, want);
    const known = held.get(cellId);
    send({ type: 'hive-cell-detail', cellId, ...(known && known.epoch === epoch ? { known: known.key } : {}) }, { quiet: true, onReply: (frame) => {
      inflight.delete(cellId);
      if (!frame?.ok || frame.metaEpoch !== epoch) { onChange(); return; }
      asked.set(cellId, { key: want, epoch, at: now(), ok: true });
      if (frame.unchanged) return;
      held.set(cellId, { epoch, key: frame.key, data: frame });
      version += 1;
      onChange();
    } });
  };

  return {
    apply(hive, cellId) {
      const cell = cellId ? hive?.cells?.[cellId] : null;
      if (!cell?.detailKey) return hive;
      for (const id of held.keys()) if (id !== cellId) held.delete(id);
      const epoch = hive.metaEpoch;
      let got = held.get(cellId);
      if (got && got.epoch !== epoch) { held.delete(cellId); got = null; }
      if (got?.key !== cell.detailKey) request(cellId, cell.detailKey, epoch);
      if (memo && memo.hive === hive && memo.cellId === cellId && memo.version === version) return memo.out;
      const out = { ...hive, cells: { ...hive.cells, [cellId]: overlayDetail(cell, got?.data) } };
      memo = { hive, cellId, version, out };
      return out;
    },
  };
}
