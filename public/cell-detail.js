// The board graph carries each hive in compact form (see compactCell on the
// server). The open hive's full conversation is read with hive-cell-detail
// and laid over its compact form. A copy older than the graph's detailKey
// stays in use, overlaid with the graph's newer messages, requests and
// topics, until the current copy arrives.

const RETRY_MS = 5000;

const byId = (list) => new Map(list.map((x) => [x.id, x]));

// A held request the graph no longer keeps in full has since been answered,
// dismissed or delivered: it takes the graph's marks, so it never reads as
// still needing the human. One the graph no longer lists at all is gone.
function currentRequests(cell, held) {
  const out = {};
  for (const [id, r] of Object.entries(held || {})) {
    if (cell.requests?.[id]) continue;
    const mark = cell.requestMarks?.[id];
    if (!mark) { if (!cell.requestMarks) out[id] = r; continue; }
    out[id] = {
      ...r, state: mark.state,
      ...(mark.answer ? { answer: { ...r.answer, ...mark.answer } } : {}),
      ...(mark.resolution ? { resolution: { ...r.resolution, ...mark.resolution } } : {}),
      ...(mark.delivery ? { delivery: { ...r.delivery, state: mark.delivery.state } } : {}),
    };
  }
  return { ...out, ...cell.requests };
}

export function overlayDetail(cell, got) {
  if (!got) return { ...cell, threads: (cell.threads || []).filter((t) => !t.slim), topicLinks: cell.threads || [], detailLoading: true };
  const fields = { messages: got.messages, threads: got.threads, requests: got.requests, threadsTruncated: got.threadsTruncated, threadsAfter: got.threadsAfter };
  if (got.key === cell.detailKey) return { ...cell, ...fields };
  const fresh = byId(cell.messages || []);
  const known = new Set(got.messages.map((m) => m.id));
  const messages = [...got.messages.map((m) => fresh.get(m.id) || m), ...(cell.messages || []).filter((m) => !known.has(m.id))];
  const full = (cell.threads || []).filter((t) => !t.slim);
  const freshTopics = byId(full);
  const knownTopics = new Set(got.threads.map((t) => t.id));
  const threads = [...full.filter((t) => !knownTopics.has(t.id)), ...got.threads.map((t) => freshTopics.get(t.id) || t)];
  return { ...cell, ...fields, messages, threads, requests: currentRequests(cell, got.requests) };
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
      if (!frame.unchanged) {
        held.set(cellId, { epoch, key: frame.key, data: frame });
        version += 1;
      }
      const ok = held.get(cellId)?.key === frame.key;
      asked.set(cellId, { key: want, epoch, at: ok ? now() : -Infinity, ok });
      onChange();
    } });
  };

  return {
    apply(hive, cellId) {
      const cell = cellId ? hive?.cells?.[cellId] : null;
      if (!cell?.detailKey) return hive;
      const drop = (id) => { held.delete(id); asked.delete(id); };
      for (const id of [...held.keys(), ...asked.keys()]) if (id !== cellId) drop(id);
      const epoch = hive.metaEpoch;
      let got = held.get(cellId);
      if (got && got.epoch !== epoch) { drop(cellId); got = null; }
      if (got?.key !== cell.detailKey) request(cellId, cell.detailKey, epoch);
      if (memo && memo.hive === hive && memo.cellId === cellId && memo.version === version) return memo.out;
      const out = { ...hive, cells: { ...hive.cells, [cellId]: overlayDetail(cell, got?.data) } };
      memo = { hive, cellId, version, out };
      return out;
    },
  };
}
