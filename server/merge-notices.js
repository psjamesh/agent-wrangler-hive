import { GROUP_KINDS, normalizeIssue } from './bead-model.js';
import { isCurrent, runtimeKey } from './lifetime.js';
import { safeDeliver } from './sessions.js';
import { liveClaimant } from './tracking.js';

const DELIVERY_TIMEOUT_MS = 15000;
const RETAIN_MS = 30 * 86400000;
const SKIP_KINDS = new Set([...GROUP_KINDS, 'external']);
const UNDELIVERED = new Set(['failed', 'uncertain', 'undeliverable']);
const inFlight = new WeakMap();

const stamp = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' ? Date.parse(value) || 0 : 0;

export function startMergeNotices(doc, at) {
  if (!Number.isFinite(doc.mergeNoticesSince)) doc.mergeNoticesSince = at;
}

export function queueMergeNotices(doc, record, previous, at) {
  if (previous?.state !== 'OPEN' || record?.state !== 'MERGED' || !record.nodeId || previous.nodeId !== record.nodeId) return;
  const mergedAt = stamp(record.mergedAt);
  if (!Number.isFinite(doc.mergeNoticesSince) || (mergedAt && mergedAt < doc.mergeNoticesSince)) return;
  const seen = new Set();
  for (const { cellId, beadId, kind } of record.associations || []) {
    if (kind === 'cell-root' || !beadId || !doc.cells?.[cellId] || seen.has(`${cellId}|${beadId}`)) continue;
    seen.add(`${cellId}|${beadId}`);
    const key = JSON.stringify([beadId, record.url, record.nodeId]);
    const notices = (doc.cells[cellId].mergeNotices ||= {});
    if (notices[key]) continue;
    notices[key] = { beadId, url: record.url, mergeSha: record.mergeSha || null, mergedAt: mergedAt || null, queuedAt: at, state: 'pending' };
  }
}

export function mergeNoticeText(bead, notice, toQueen) {
  const merged = notice.mergeSha ? `merged as ${notice.mergeSha}` : 'merged';
  return `[Hive] PR ${notice.url} linked to ${bead.id} (${bead.title || bead.id}) ${merged}.${toQueen ? ' The cell has no owner session.' : ''}`;
}

async function bounded(host, sessionId, body, rt, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      safeDeliver(host, sessionId, body, rt),
      new Promise(resolve => { timer = setTimeout(() => resolve({ state: 'uncertain', error: 'Merge notice delivery timed out; it may still arrive.' }), timeoutMs); timer.unref?.(); }),
    ]);
  } catch (err) {
    return { state: 'uncertain', error: err?.message || String(err) };
  } finally { clearTimeout(timer); }
}

export async function deliverMergeNotices(rt, host, now = Date.now(), { timeoutMs = DELIVERY_TIMEOUT_MS } = {}) {
  const key = runtimeKey(rt);
  const sending = inFlight.get(key) || new Set();
  inFlight.set(key, sending);
  const active = () => isCurrent(rt, host) && !rt.metadata.error;
  const housekeeping = (cell, id, notice) => (notice.state === 'sending' && !sending.has(`${cell.id}|${id}`))
    || (!['pending', 'sending'].includes(notice.state) && now - (notice.finishedAt || notice.queuedAt || 0) > RETAIN_MS);
  if (rt.metadata.cells().some(cell => Object.entries(cell.mergeNotices || {}).some(([id, notice]) => housekeeping(cell, id, notice)))) rt.metadata.mutate(d => {
    for (const cell of Object.values(d.cells || {})) for (const [id, notice] of Object.entries(cell.mergeNotices || {})) {
      if (notice.state === 'sending' && !sending.has(`${cell.id}|${id}`)) Object.assign(notice, { state: 'uncertain', error: 'Hive restarted while this notice was being delivered; it may or may not have arrived.', finishedAt: now });
      if (!['pending', 'sending'].includes(notice.state) && now - (notice.finishedAt || notice.queuedAt || 0) > RETAIN_MS) delete cell.mergeNotices[id];
    }
  });
  const pending = [];
  for (const cell of rt.metadata.cells()) if (cell.enabled && !cell.snapshot) for (const [id, notice] of Object.entries(cell.mergeNotices || {})) {
    if (notice.state === 'pending') pending.push({ cell, id, notice });
  }
  for (const { cell, id, notice } of pending) {
    if (!active()) return;
    let bead;
    try {
      const raw = await rt.beads.show(notice.beadId);
      bead = raw && normalizeIssue(raw);
    } catch { continue; }
    if (!active()) return;
    const settle = fields => rt.metadata.mutate(d => {
      const saved = d.cells[cell.id]?.mergeNotices?.[id];
      if (saved) Object.assign(saved, fields, { finishedAt: now });
    });
    if (!bead || bead.status === 'closed' || SKIP_KINDS.has(bead.kind)) {
      settle({ state: 'skipped', reason: !bead ? 'missing' : bead.status === 'closed' ? 'closed' : bead.kind });
      continue;
    }
    const owner = bead.ownerSessionId || null;
    const recipient = owner || cell.queenSessionId || null;
    if (!recipient || !liveClaimant(host, recipient)) {
      const who = owner ? `owner session ${owner}` : cell.queenSessionId ? `queen ${cell.queenSessionId}` : 'any session (no owner and no queen)';
      settle({ state: 'undeliverable', recipient, owner, error: recipient ? `Cannot deliver to ${who}: it is archived, exited or unknown.` : `Cannot deliver to ${who}.` });
      continue;
    }
    const token = `${cell.id}|${id}`;
    sending.add(token);
    rt.metadata.mutate(d => {
      const saved = d.cells[cell.id]?.mergeNotices?.[id];
      if (saved) Object.assign(saved, { state: 'sending', recipient, owner, sentAt: now });
    });
    try {
      const result = await bounded(host, recipient, mergeNoticeText(bead, notice, !owner), rt, timeoutMs);
      if (!active()) return;
      settle({ state: result?.state || 'uncertain', error: result?.error || '' });
    } finally {
      sending.delete(token);
    }
  }
}

export function mergeNoticeFlags(cell, beads, ids) {
  const flags = [];
  for (const [id, notice] of Object.entries(cell?.mergeNotices || {})) {
    const bead = beads[notice.beadId];
    if (!UNDELIVERED.has(notice.state) || !ids.has(notice.beadId) || !bead || bead.status === 'closed') continue;
    if (['delivered', 'uncertain'].includes(notice.flagNotice?.state)) continue;
    const to = notice.owner ? `its owner ${notice.owner}` : 'the queen (the cell has no owner)';
    const why = notice.state === 'undeliverable' ? notice.error || 'no live recipient'
      : notice.state === 'uncertain' ? `delivery is uncertain: ${notice.error || 'it may not have arrived'}` : `delivery failed: ${notice.error || 'unknown error'}`;
    flags.push({
      kind: 'merge_notice_undelivered', subject: id, state: notice.state, since: notice.finishedAt || notice.queuedAt,
      reason: `PR ${notice.url} linked to ${bead.id} (${bead.title || bead.id}) merged${notice.mergeSha ? ` as ${notice.mergeSha}` : ''}, but the notice to ${to} was not delivered: ${why}.`,
      fields: { bead_id: bead.id, session_id: notice.owner || null, pr_url: notice.url, notice_id: id },
    });
  }
  return flags;
}

export function markMergeNoticeFlag(d, cellId, noticeId, fields) {
  const notice = d.cells[cellId]?.mergeNotices?.[noticeId];
  if (notice) notice.flagNotice = { ...(notice.flagNotice || {}), ...fields };
}
