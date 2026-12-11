import { sessionLabel, statusDot } from './model.js';
import { canonicalPrUrl } from './pr-url.js';

const ROLE_LABEL = { worker: 'Worker', review: 'Reviewer', reviewer: 'Reviewer', helper: 'Helper', coordinator: 'Coordinator' };
const MAX_PRS = 3;

export function roleLabel(role) {
  const r = String(role || '').trim();
  return ROLE_LABEL[r] || (r ? r[0].toUpperCase() + r.slice(1) : 'Session');
}

export function sessionProblem(graph, sessionId) {
  const dot = statusDot(graph, sessionId);
  if (dot === 'archived') return 'Session archived';
  if (dot === 'gone') return 'Session not on the board';
  return null;
}

export function cellSessions(cell, bead) {
  const out = [];
  const seen = new Set();
  const add = (sessionId, role) => {
    if (!sessionId || seen.has(sessionId)) return;
    seen.add(sessionId);
    out.push({ sessionId, role });
  };
  add(bead.ownerSessionId, 'worker');
  for (const b of cell?.bindings || []) if (b.beadId === bead.id) add(b.sessionId, b.role);
  return out;
}

function workerSession(cell, bead) {
  if (bead.ownerSessionId) return bead.ownerSessionId;
  return (cell?.bindings || []).find(b => b.beadId === bead.id && b.role === 'worker')?.sessionId || null;
}

function menuPrs(prs) {
  const seen = new Map();
  for (const pr of prs || []) {
    const url = canonicalPrUrl(pr?.url);
    if (!url || seen.has(url)) continue;
    seen.set(url, { url, number: url.split('/').at(-1), state: pr.state || null });
  }
  const list = [...seen.values()];
  const open = list.filter(pr => pr.state !== 'MERGED' && pr.state !== 'CLOSED');
  return (open.length ? open : list.slice(-1)).slice(0, MAX_PRS);
}

const prSuffix = state => (state === 'MERGED' ? ' (merged)' : state === 'CLOSED' ? ' (closed)' : '');

export function cellMenuEntries({ graph, cell, bead, prs = [] }) {
  if (!bead) return [];
  const entries = cellSessions(cell, bead).map(({ sessionId, role }) => {
    const reason = sessionProblem(graph, sessionId);
    const label = `Open ${roleLabel(role).toLowerCase()}: ${sessionLabel(graph, sessionId)}`;
    return {
      key: `session:${sessionId}`,
      kind: 'session',
      sessionId,
      label,
      title: label,
      href: reason ? null : `#session=${encodeURIComponent(sessionId)}`,
      disabled: Boolean(reason),
      reason,
    };
  });
  if (bead.kind === 'workstream') return entries;
  const shownPrs = menuPrs(prs);
  const worker = workerSession(cell, bead);
  const workerProblem = worker ? sessionProblem(graph, worker) : 'No worker session on this cell';
  entries.push({
    key: 'diff',
    kind: 'diff',
    sessionId: workerProblem ? null : worker,
    label: 'View changes',
    disabled: Boolean(workerProblem),
    reason: workerProblem && worker ? `Worker ${workerProblem.toLowerCase()}` : workerProblem,
    note: workerProblem ? null : `Opens on uncommitted work; pick Full branch${shownPrs.some(pr => !prSuffix(pr.state)) ? ' or the PR' : ''} at the top of the diff.`,
  });
  if (!shownPrs.length) {
    entries.push({ key: 'pr', kind: 'pr', label: 'Open PR on GitHub', disabled: true, reason: 'No PR linked to this cell' });
  } else {
    for (const pr of shownPrs) entries.push({
      key: `pr:${pr.url}`,
      kind: 'pr',
      label: `Open PR #${pr.number}${prSuffix(pr.state)} on GitHub`,
      href: `${pr.url}/files`,
      disabled: false,
      reason: null,
    });
  }
  return entries;
}

export function hasCellMenuEntries(entries) {
  return entries.some(e => !e.disabled);
}
