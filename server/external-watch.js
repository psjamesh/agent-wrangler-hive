import { descendantIds } from './bead-model.js';
import { HiveError, journaled, withLock, closeRecorded, evidenceInput, UNSETTLED } from './ops.js';
import { cellOfBead } from './access.js';
import { runGh } from './pr-labels.js';
import { safeDeliver } from './sessions.js';
import { isCurrent } from './lifetime.js';

export const WATCH_INTERVAL_MS = 5 * 60000;
export const MAX_CHECKS_PER_PASS = 20;
export const CHECK_CONCURRENCY = 4;
export const ALERT_AFTER_FAILURES = 3;
export const RECENT_CLOSURE_MS = 7 * 86400000;
const BASE_BACKOFF_MS = 5 * 60000;
const MAX_BACKOFF_MS = 60 * 60000;
const DELIVERY_TIMEOUT_MS = 15000;
const MAX_DELIVERY_ATTEMPTS = 3;
const ACTOR = 'hive';

const WATCH_URL = /^https:\/\/(?:www\.)?github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]{1,100})\/(pull|issues)\/([1-9]\d{0,9})\/?(?:[?#].*)?$/i;
export const WATCH_URL_HELP = 'watch_url must be a github.com pull request or issue URL, such as https://github.com/example-org/example-repo/pull/12 or https://github.com/example-org/example-repo/issues/34. An empty string clears it.';

export function parseWatchUrl(value) {
  if (typeof value !== 'string') return null;
  const m = WATCH_URL.exec(value.trim());
  if (!m || m[2] === '.' || m[2] === '..') return null;
  const kind = m[3].toLowerCase() === 'pull' ? 'pr' : 'issue';
  return { url: `https://github.com/${m[1]}/${m[2]}/${kind === 'pr' ? 'pull' : 'issues'}/${m[4]}`, kind, repo: `${m[1]}/${m[2]}`, number: Number(m[4]) };
}

// Validates a watch_url argument: undefined leaves it unchanged, '' clears
// it, anything else must be a GitHub pull request or issue URL.
export function watchUrlArg(value, kind, field = 'watch_url') {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new HiveError(WATCH_URL_HELP);
  if (!value.trim()) return '';
  const parsed = parseWatchUrl(value);
  if (!parsed) throw new HiveError(`${field}: ${WATCH_URL_HELP}`);
  if (kind !== 'external') throw new HiveError(`${field} applies only to kind "external" cells: it closes the prerequisite when the watched pull request merges or issue closes.`);
  return parsed.url;
}

export const backoff = failures => Math.min(BASE_BACKOFF_MS * (2 ** Math.max(0, failures - 1)), MAX_BACKOFF_MS);

const errorText = err => String(err?.stderr || err?.message || err || 'gh failed').replace(/\s+/g, ' ').trim().slice(0, 300);
// Failures of gh itself (missing, signed out, rate limited) affect every
// watch at once and are one outage; anything else belongs to its URL.
export function ghWide(err) {
  const text = `${err?.message || ''} ${err?.stderr || ''}`;
  return err?.code === 'ENOENT' || /not authenticated|not logged in|gh auth login|authentication|HTTP (?:401|429)|rate.?limit/i.test(text);
}

export async function observeWatch(gh, watch) {
  const args = watch.kind === 'pr'
    ? ['pr', 'view', watch.url, '--json', 'state,mergedAt,closedAt']
    : ['issue', 'view', watch.url, '--json', 'state,closedAt,stateReason'];
  const value = JSON.parse(await gh(args));
  const state = String(value?.state || '').toUpperCase();
  if (!['OPEN', 'CLOSED', 'MERGED'].includes(state)) throw new Error(`Unexpected state ${JSON.stringify(value?.state)} from gh.`);
  const stamp = v => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
  const reason = typeof value.stateReason === 'string' && /^[A-Z_]{1,40}$/i.test(value.stateReason) ? value.stateReason.toLowerCase().replace(/_/g, ' ') : null;
  return { state, mergedAt: stamp(value.mergedAt), closedAt: stamp(value.closedAt), ...(reason ? { stateReason: reason } : {}) };
}

// Whether an observation means the prerequisite is met: a merged pull
// request, or a closed issue. A pull request closed unmerged is not.
export function metBy(kind, observed) {
  if (kind === 'pr') return observed.state === 'MERGED';
  return observed.state === 'CLOSED' || observed.state === 'MERGED';
}

// Hive's record that it closed this cell for this URL, written only after
// the close succeeded. A reopen after that means a person disagreed, so Hive
// stops watching that URL. Evidence alone is no proof: it is written before
// the close and survives a refused or interrupted one.
export const alreadyClosedFor = (doc, id, url) => doc.externalClosures?.[id]?.state === 'closed' && doc.externalClosures[id].url === url;

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const openBlockers = (graph, id, except) => (graph.edges || [])
  .filter(e => e.dependent === id && e.blocking && e.prerequisite !== except && graph.beads[e.prerequisite] && graph.beads[e.prerequisite].status !== 'closed')
  .map(e => e.prerequisite);

export function dependentsOf(rt, id) {
  const graph = rt.snapshots.graph;
  const seen = new Set();
  const out = [];
  for (const e of graph.edges || []) {
    if (e.prerequisite !== id || !e.blocking || seen.has(e.dependent)) continue;
    seen.add(e.dependent);
    const bead = graph.beads[e.dependent];
    if (!bead || bead.status === 'closed') continue;
    const waiting = openBlockers(graph, bead.id, id);
    out.push({ bead_id: bead.id, title: bead.title, cell_id: cellOfBead(rt, bead.id)?.id || null, owner_session_id: bead.ownerSessionId || null, ready: !waiting.length, waiting_on: waiting });
  }
  return out;
}

const met = c => c.kind === 'pr' ? `was merged${c.eventAt ? ` at ${c.eventAt}` : ''}` : `was closed${c.stateReason ? ` as ${c.stateReason}` : ''}${c.eventAt ? ` at ${c.eventAt}` : ''}`;
const dependentLine = d => `${d.bead_id} "${d.title}"${d.cell_id ? ` in hive ${d.cell_id}` : ''}: ${d.ready ? 'now ready to continue' : `still waiting on ${d.waiting_on.join(', ')}`}; ${d.owner_session_id ? `holder ${d.owner_session_id}` : 'unclaimed'}`;

export function closureText(c, { holderOf = null } = {}) {
  if (holderOf) {
    return `[Hive] A prerequisite of your cell ${holderOf.bead_id} is met: external cell ${c.beadId} "${c.title}" closed automatically because ${c.url} ${met(c)}. ${holderOf.ready ? `${holderOf.bead_id} has no other open prerequisites and can continue.` : `${holderOf.bead_id} still waits on ${holderOf.waiting_on.join(', ')}.`} Re-read hive_context({ scope: "bead", bead_id: "${holderOf.bead_id}" }) before continuing.`;
  }
  return [
    `[Hive] External prerequisite ${c.beadId} "${c.title}" in hive ${c.cellId} closed automatically (outcome done) because ${c.url} ${met(c)}. The evidence is on the cell.`,
    c.dependents.length ? `It unblocked:\n${c.dependents.map(d => `- ${dependentLine(d)}`).join('\n')}` : 'No open cell was waiting on it.',
    'Holders of those cells were told too. If this closure is wrong, reopen the external cell; Hive then stops watching it until its watch_url changes. Do not post this to the conversation unless the human must act.',
  ].join('\n');
}

export function unmergedText(w) {
  return `[Hive] The watched pull request of external prerequisite ${w.beadId} "${w.title}" in hive ${w.cellId} was closed without merging${w.closedAt ? ` at ${w.closedAt}` : ''}: ${w.url}. The cell stays open and its dependents keep waiting. Decide whether the prerequisite is still needed: set a new watch_url with hive_update_bead, close the cell with hive_finish_bead, or remove its links. This is the only alert for this close.`;
}

export function failureText(items, wide) {
  const list = items.map(w => `- ${w.beadId} "${w.title}": ${w.url}`).join('\n');
  return wide
    ? `[Hive] Hive cannot run gh to check watched external prerequisites: ${wide.message}. Affected cells:\n${list}\nHive keeps retrying with backoff and will not alert again until a check succeeds. Fix gh (for example gh auth login) on the Agent Wrangler host.`
    : `[Hive] Hive cannot check the watched URL of these external prerequisites after ${ALERT_AFTER_FAILURES} or more attempts:\n${items.map(w => `- ${w.beadId} "${w.title}": ${w.url} (${w.error?.message || 'unknown error'})`).join('\n')}\nHive keeps retrying with backoff and will not alert again for a cell until its check succeeds. Correct watch_url or the access it needs, or close the cell yourself.`;
}

// Watches the GitHub URLs of open external cells in enabled hives and closes
// a cell when its pull request merges or its issue closes, then tells the
// queen and the holders of the cells that waited on it.
export function createExternalWatch({ runtime: rt, host, gh = runGh, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, intervalMs = WATCH_INTERVAL_MS, setRepeat = setInterval, clearRepeat = clearInterval }) {
  let stopped = false, running = null, cursor = null, repeat = null;
  const inFlight = new Set();
  const active = () => !stopped && isCurrent(rt, host) && rt.host === host && !rt.metadata.error;
  const usable = () => active() && rt.beads.status.state === 'ready' && rt.snapshots.current?.loadedAt && !rt.snapshots.current.error && rt.snapshots.hierarchyCurrent !== false;
  const iso = () => new Date(now()).toISOString();

  async function deliver(sessionId, body) {
    let timer;
    try {
      return await Promise.race([
        safeDeliver(host, sessionId, body, rt),
        new Promise(resolve => { timer = setTimer(() => resolve({ state: 'uncertain', error: 'Delivery timed out; it may still arrive.' }), DELIVERY_TIMEOUT_MS); timer?.unref?.(); }),
      ]);
    } finally { clearTimer(timer); }
  }

  // A receipt can be sent (again) when there is none, or the last attempt
  // failed outright and the attempt budget remains. "sending", "uncertain"
  // and "delivered" are never repeated.
  const owed = receipt => !receipt || (receipt.state === 'failed' && (receipt.attempts || 0) < MAX_DELIVERY_ATTEMPTS);

  // Sends one notice per recipient, recording "sending" first so a restart
  // never repeats a delivery whose outcome it cannot know.
  async function notify(key, holder, recipients, text) {
    for (const sessionId of recipients) {
      if (!active()) return;
      const flight = `${key}:${sessionId}`;
      const receipt = holder(rt.metadata.read())?.notices?.[sessionId];
      if (inFlight.has(flight) || !owed(receipt)) continue;
      const session = host.sessions?.get?.(sessionId);
      if (!session || session.archived || typeof host.deliver !== 'function') {
        if (!receipt) rt.metadata.mutate(d => { const rec = holder(d); if (rec) (rec.notices ||= {})[sessionId] = { state: 'skipped', at: now(), error: session?.archived ? 'Session archived.' : 'Session unavailable.' }; });
        continue;
      }
      const attempts = (receipt?.attempts || 0) + 1;
      rt.metadata.mutate(d => { const rec = holder(d); if (rec) (rec.notices ||= {})[sessionId] = { state: 'sending', at: now(), attempts }; });
      inFlight.add(flight);
      let result;
      try { result = await deliver(sessionId, text(sessionId)); } finally { inFlight.delete(flight); }
      if (!active()) return;
      rt.metadata.mutate(d => { const rec = holder(d); if (rec) (rec.notices ||= {})[sessionId] = { state: result.state, at: now(), attempts, ...(result.error ? { error: result.error } : {}) }; });
      rt.changed?.();
    }
  }

  function closureRecipients(closure) {
    const queen = rt.metadata.cell(closure.cellId)?.queenSessionId;
    const out = new Map();
    if (queen) out.set(queen, null);
    for (const d of closure.dependents) {
      if (d.owner_session_id && !out.has(d.owner_session_id)) out.set(d.owner_session_id, d);
      const otherQueen = d.cell_id && d.cell_id !== closure.cellId ? rt.metadata.cell(d.cell_id)?.queenSessionId : null;
      if (otherQueen && !out.has(otherQueen)) out.set(otherQueen, null);
    }
    return out;
  }

  const closureAt = id => d => d.externalClosures?.[id];
  const unmergedAt = id => d => d.externalWatches?.[id]?.unmerged;
  const failureAt = id => d => d.externalWatches?.[id]?.failureAlert;
  const wideAt = d => d.externalWatchGh?.alert;

  // A "sending" receipt this process is not sending was cut off by a restart:
  // its outcome is unknown, so it is never repeated.
  function settleInterrupted() {
    const stale = (prefix, notices) => { for (const [sid, r] of Object.entries(notices || {})) if (r.state === 'sending' && !inFlight.has(`${prefix}:${sid}`)) Object.assign(r, { state: 'uncertain', error: 'Hive stopped while this notice was being sent; it may have arrived.' }); };
    rt.metadata.mutate(d => {
      for (const [id, c] of Object.entries(d.externalClosures || {})) stale(`closure:${id}`, c.notices);
      for (const [id, w] of Object.entries(d.externalWatches || {})) { stale(`unmerged:${id}`, w.unmerged?.notices); stale(`failure:${id}`, w.failureAlert?.notices); }
      stale('gh', d.externalWatchGh?.alert?.notices);
    });
  }

  async function deliverOwed() {
    for (const [id, closure] of Object.entries(rt.metadata.read().externalClosures || {})) {
      if (!active()) return;
      const cell = rt.metadata.cell(closure.cellId);
      if (closure.state !== 'closed' || closure.archived || !cell?.enabled || cell.snapshot) continue;
      if (!closure.recipients) {
        const recipients = closureRecipients(closure);
        rt.metadata.mutate(d => Object.assign(d.externalClosures[id], { recipients: [...recipients.keys()], holders: Object.fromEntries([...recipients].filter(([, dep]) => dep).map(([sid, dep]) => [sid, dep.bead_id])) }));
      }
      const c = rt.metadata.read().externalClosures[id];
      await notify(`closure:${id}`, closureAt(id), c.recipients, sid => closureText(c, { holderOf: c.holders?.[sid] ? c.dependents.find(dep => dep.bead_id === c.holders[sid]) : null }));
    }
    for (const [id, rec] of Object.entries(rt.metadata.read().externalWatches || {})) {
      if (!active()) return;
      const cell = rt.metadata.cell(rec.cellId);
      if (!rec.unmerged || !cell?.enabled || cell.snapshot) continue;
      if (!rec.unmerged.recipients && cell.queenSessionId) rt.metadata.mutate(d => { d.externalWatches[id].unmerged.recipients = [cell.queenSessionId]; });
      const unmerged = rt.metadata.read().externalWatches[id].unmerged;
      if (unmerged.recipients) await notify(`unmerged:${id}`, unmergedAt(id), unmerged.recipients, () => unmergedText(unmerged));
    }
  }

  // Open external cells with a watch URL in enabled, non-snapshot hives.
  function watched() {
    const graph = rt.snapshots.graph;
    const out = [];
    for (const cell of rt.metadata.cells()) {
      if (!cell.enabled || cell.snapshot || !cell.rootBeadId || !graph.beads[cell.rootBeadId]) continue;
      for (const id of descendantIds(graph.beads, cell.rootBeadId)) {
        const bead = graph.beads[id];
        const parsed = bead?.kind === 'external' && bead.status !== 'closed' ? parseWatchUrl(bead.watchUrl) : null;
        if (parsed) out.push({ beadId: id, cellId: cell.id, queen: cell.queenSessionId || null, title: bead.title, bead, ...parsed });
      }
    }
    return out;
  }

  // Whether an observation made for `w` still applies: same hive, still
  // enabled, the cell still open, external and watching the same URL.
  function stillWatched(w) {
    const cell = rt.metadata.cell(w.cellId);
    const bead = rt.snapshots.graph.beads[w.beadId];
    return Boolean(cell?.enabled && !cell.snapshot && bead && bead.status !== 'closed' && bead.kind === 'external'
      && parseWatchUrl(bead.watchUrl)?.url === w.url && cellOfBead(rt, w.beadId)?.id === w.cellId);
  }

  function due() {
    const doc = rt.metadata.read();
    const out = watched().filter(w => {
      const closure = doc.externalClosures?.[w.beadId];
      if (closure?.url === w.url && closure.state !== 'failed') return false;
      const rec = doc.externalWatches?.[w.beadId];
      return !(rec?.url === w.url && now() < (rec.retryAt || 0));
    });
    out.sort((a, b) => a.beadId.localeCompare(b.beadId));
    const start = cursor ? out.findIndex(w => w.beadId > cursor) : 0;
    return start > 0 ? [...out.slice(start), ...out.slice(0, start)] : out;
  }

  // The active watch record follows the cell's current URL: a new or changed
  // URL, or a cell that is gone, closed or no longer external, drops it.
  // Closure history is separate: shown for a week, then kept in compact form
  // while the cell still watches that URL, so a reopen is never re-closed.
  function syncRecords() {
    const graph = rt.snapshots.graph;
    const at = now();
    rt.metadata.mutate(d => {
      d.externalWatches ||= {};
      d.externalClosures ||= {};
      for (const [id, rec] of Object.entries(d.externalWatches)) {
        const bead = graph.beads[id];
        const parsed = bead && bead.kind === 'external' && bead.status !== 'closed' ? parseWatchUrl(bead.watchUrl) : null;
        if (!parsed || parsed.url !== rec.url) delete d.externalWatches[id];
      }
      for (const [id, c] of Object.entries(d.externalClosures)) {
        if (['closing', 'uncertain'].includes(c.state)) continue;
        const sending = Object.values(c.notices || {}).some(r => r.state === 'sending');
        const bead = graph.beads[id];
        const sameUrl = bead && parseWatchUrl(bead.watchUrl)?.url === c.url;
        if (c.state === 'failed' && (!bead || bead.status === 'closed' || !sameUrl)) delete d.externalClosures[id];
        else if (c.state === 'closed' && at - (c.at || 0) > RECENT_CLOSURE_MS && !sending) {
          if (!sameUrl) delete d.externalClosures[id];
          else if (!c.archived) d.externalClosures[id] = { state: 'closed', archived: true, at: c.at, beadId: c.beadId, cellId: c.cellId, title: c.title, url: c.url, kind: c.kind, eventAt: c.eventAt, notices: c.notices || {}, dependents: [] };
        }
      }
    });
  }

  function watchRecord(d, w) {
    d.externalWatches ||= {};
    const rec = d.externalWatches[w.beadId];
    if (rec?.url === w.url) return rec;
    return (d.externalWatches[w.beadId] = { beadId: w.beadId, cellId: w.cellId, url: w.url, kind: w.kind });
  }

  function recordFailure(w, err) {
    const message = errorText(err);
    rt.metadata.mutate(d => {
      const rec = watchRecord(d, w);
      rec.failures = (rec.failures || 0) + 1;
      rec.failureSince ||= now();
      rec.error = { message, at: now() };
      rec.retryAt = now() + backoff(rec.failures);
    });
  }

  function recordWide(err) {
    const message = errorText(err);
    rt.metadata.mutate(d => {
      const g = d.externalWatchGh ||= { failures: 0 };
      g.failures = (g.failures || 0) + 1;
      g.since ||= now();
      g.message = message;
      g.at = now();
      g.retryAt = now() + backoff(g.failures);
    });
  }

  function recordObservation(w, observed) {
    rt.metadata.mutate(d => {
      const rec = watchRecord(d, w);
      Object.assign(rec, { cellId: w.cellId, checkedAt: now(), state: observed.state, failures: 0 });
      delete rec.retryAt; delete rec.error; delete rec.failureSince; delete rec.failureAlert;
      if (w.kind === 'pr' && observed.state === 'CLOSED') {
        if (rec.unmerged?.closedAt !== (observed.closedAt || 'unknown')) rec.unmerged = { closedAt: observed.closedAt || 'unknown', at: now(), beadId: w.beadId, cellId: w.cellId, title: w.title, url: w.url, notices: {} };
      } else if (observed.state === 'OPEN' && rec.unmerged) {
        delete rec.unmerged;
      }
      if (!metBy(w.kind, observed)) delete rec.blocked;
      if (d.externalWatchGh) delete d.externalWatchGh;
    });
  }

  async function close(w, observed) {
    return withLock(`bead:${w.beadId}`, async () => {
      if (!usable()) return;
      await rt.snapshots.refresh();
      if (!usable() || !stillWatched(w)) return;
      const doc = rt.metadata.read();
      if (Object.values(doc.operations || {}).some(op => UNSETTLED.has(op.state) && (op.beadIds?.includes(w.beadId) || op.intent?.beadId === w.beadId))) return;
      const graph = rt.snapshots.graph;
      const blockers = openBlockers(graph, w.beadId);
      const children = Object.values(graph.beads).filter(b => b.parentId === w.beadId && b.status !== 'closed').map(b => b.id);
      if (blockers.length || children.length) {
        rt.metadata.mutate(d => { watchRecord(d, w).blocked = { at: now(), reason: blockers.length ? `waits on ${blockers.join(', ')}` : `has open child cells ${children.join(', ')}` }; });
        return;
      }
      const eventAt = (w.kind === 'pr' ? observed.mergedAt : observed.closedAt) || observed.closedAt || null;
      const cell = rt.metadata.cell(w.cellId);
      const closure = { state: 'closing', at: now(), beadId: w.beadId, cellId: w.cellId, title: w.title, url: w.url, kind: w.kind, observedState: observed.state, eventAt, ...(observed.stateReason && w.kind === 'issue' ? { stateReason: observed.stateReason } : {}), dependents: dependentsOf(rt, w.beadId), notices: {} };
      rt.metadata.mutate(d => { (d.externalClosures ||= {})[w.beadId] = closure; if (d.externalWatches?.[w.beadId]) delete d.externalWatches[w.beadId].blocked; });
      const what = w.kind === 'pr' ? 'Watched pull request merged' : 'Watched issue closed';
      const evidenceKind = w.kind === 'pr' ? 'external-merged' : 'external-closed';
      const recorded = (graph.beads[w.beadId]?.evidence || []).some(e => e.kind === evidenceKind && e.url === w.url);
      const add = recorded ? [] : evidenceInput([{ kind: w.kind === 'pr' ? 'external-merged' : 'external-closed', label: what, url: w.url, detail: `${w.kind === 'pr' ? 'Merged' : `Closed${closure.stateReason ? ` as ${closure.stateReason}` : ''}`} at ${eventAt || 'an unreported time'}; observed by Hive at ${iso()} and closed automatically.` }], ACTOR);
      const note = `Closed automatically by Hive: ${w.url} ${met(closure)}.`;
      try {
        const out = await journaled(rt, { kind: 'finish', cellId: w.cellId, actor: ACTOR, summary: `Finish ${w.beadId} as done`, beadIds: [w.beadId], intent: { beadId: w.beadId, outcome: 'done' } }, async (opId, phase) => {
          await closeRecorded(rt, { cell, id: w.beadId, outcome: 'done', who: ACTOR, opId, phase, add,
            summary: b => b.summary.includes(`Closed automatically by Hive: ${w.url}`) ? b.summary : [b.summary, note].filter(Boolean).join('\n\n'), reason: `${what}: ${w.url}`,
            verify: b => {
              const current = rt.metadata.cell(w.cellId);
              if (!current?.enabled || current.snapshot) throw new HiveError(`Hive ${w.cellId} was turned off before ${w.beadId} could close.`, 'conflict');
              if (b.kind !== 'external' || parseWatchUrl(b.watchUrl)?.url !== w.url) throw new HiveError(`${w.beadId} changed before Hive could close it.`, 'conflict');
            } });
          return { journal: { outcome: 'done', watched: w.url } };
        });
        rt.metadata.mutate(d => { const c = d.externalClosures?.[w.beadId]; if (c) Object.assign(c, { state: 'closed', opId: out.opId, at: now() }); });
        await rt.snapshots.refresh();
      } catch (err) {
        const state = ['uncertain', 'partial'].includes(err?.code) ? 'uncertain' : 'failed';
        rt.metadata.mutate(d => { const c = d.externalClosures?.[w.beadId]; if (c) Object.assign(c, { state, error: errorText(err), opId: err?.opId || null }); });
        rt.log(`hive: could not close watched external cell ${w.beadId}: ${err.message}`);
      }
    });
  }

  // A close left uncertain, or interrupted by a restart, is settled from the
  // store: once the cell shows closed with outcome done, the closure counts and
  // its notices are owed; while it is open and nothing is unsettled, it is
  // checked again.
  function settleUncertain() {
    const graph = rt.snapshots.graph;
    const doc = rt.metadata.read();
    const unsure = Object.entries(doc.externalClosures || {}).filter(([, c]) => ['uncertain', 'closing'].includes(c.state));
    const settled = unsure.filter(([id]) => graph.beads[id]?.status === 'closed' && graph.beads[id].outcome === 'done').map(([id]) => id);
    const failed = unsure.filter(([id]) => graph.beads[id]?.status !== 'closed' && !Object.values(doc.operations || {}).some(op => UNSETTLED.has(op.state) && (op.beadIds?.includes(id) || op.intent?.beadId === id))).map(([id]) => id);
    if (settled.length || failed.length) rt.metadata.mutate(d => {
      for (const id of settled) d.externalClosures[id].state = 'closed';
      for (const id of failed) d.externalClosures[id].state = 'failed';
    });
  }

  // One alert per failure episode and queen: a URL that failed
  // ALERT_AFTER_FAILURES times, or gh itself unavailable. A definite delivery
  // failure is retried a few times; anything else is not repeated until a
  // check succeeds and a new episode starts.
  async function alertFailures() {
    const doc = rt.metadata.read();
    const wide = doc.externalWatchGh?.failures >= ALERT_AFTER_FAILURES ? doc.externalWatchGh : null;
    const byQueen = new Map();
    for (const w of watched()) {
      if (!w.queen) continue;
      if (!byQueen.has(w.queen)) byQueen.set(w.queen, { urls: [], wides: [] });
      const group = byQueen.get(w.queen);
      const rec = doc.externalWatches?.[w.beadId];
      if (rec?.url === w.url && (rec.failures || 0) >= ALERT_AFTER_FAILURES && owed(rec.failureAlert?.notices?.[w.queen])) group.urls.push({ ...w, error: rec.error });
      if (wide && owed(wide.alert?.notices?.[w.queen])) group.wides.push(w);
    }
    for (const [queen, { urls, wides }] of byQueen) {
      for (const [items, isWide] of [[urls, false], [wides, true]]) {
        if (!items.length || !active()) continue;
        const session = host.sessions?.get?.(queen);
        if (!session || session.archived || typeof host.deliver !== 'function') continue;
        const receipts = d => isWide ? (d.externalWatchGh ? [(d.externalWatchGh.alert ||= { notices: {} })] : []) : items.map(w => d.externalWatches[w.beadId]).filter(Boolean).map(rec => (rec.failureAlert ||= { notices: {} }));
        const attempts = Math.max(0, ...items.map(w => (isWide ? doc.externalWatchGh.alert : doc.externalWatches?.[w.beadId]?.failureAlert)?.notices?.[queen]?.attempts || 0)) + 1;
        const flights = isWide ? [`gh:${queen}`] : items.map(w => `failure:${w.beadId}:${queen}`);
        if (flights.some(f => inFlight.has(f))) continue;
        rt.metadata.mutate(d => { for (const r of receipts(d)) r.notices[queen] = { state: 'sending', at: now(), attempts }; });
        flights.forEach(f => inFlight.add(f));
        let result;
        try { result = await deliver(queen, failureText(items, isWide ? wide : null)); } finally { flights.forEach(f => inFlight.delete(f)); }
        if (!active()) return;
        rt.metadata.mutate(d => {
          for (const r of receipts(d)) r.notices[queen] = { state: result.state, at: now(), attempts, ...(result.error ? { error: result.error } : {}) };
        });
      }
    }
  }

  async function pass() {
    if (!usable()) return;
    syncRecords();
    settleUncertain();
    settleInterrupted();
    const ghBlocked = now() < (rt.metadata.read().externalWatchGh?.retryAt || 0);
    const batch = ghBlocked ? [] : due().slice(0, MAX_CHECKS_PER_PASS);
    if (batch.length) cursor = batch.at(-1).beadId;
    const results = await mapLimit(batch, CHECK_CONCURRENCY, async w => {
      if (!usable()) return null;
      try { return { w, observed: await observeWatch(gh, w) }; }
      catch (err) { return { w, err }; }
    });
    if (!usable()) return;
    if (results.some(Boolean)) await rt.snapshots.refresh();
    if (!usable()) return;
    let wideSeen = false;
    for (const r of results) {
      if (!r || !usable() || !stillWatched(r.w)) continue;
      if (r.err) {
        if (!ghWide(r.err)) recordFailure(r.w, r.err);
        else if (!wideSeen) { wideSeen = true; recordWide(r.err); }
        continue;
      }
      recordObservation(r.w, r.observed);
      if (metBy(r.w.kind, r.observed)) await close(r.w, r.observed);
    }
    if (!usable()) return;
    await deliverOwed();
    if (!usable()) return;
    await alertFailures();
    rt.changed?.();
  }

  function run() {
    if (!active()) return Promise.resolve();
    if (!running) running = pass().catch(err => rt.log(`hive: external watch failed: ${err.message}`)).finally(() => { running = null; });
    return running;
  }

  return {
    run,
    start() {
      if (repeat || stopped) return;
      repeat = setRepeat(() => { void run(); }, intervalMs);
      repeat?.unref?.();
      void run();
    },
    stop() { stopped = true; if (repeat) clearRepeat(repeat); repeat = null; },
  };
}

// What the queen should see about watched external cells in hive_context:
// recent automatic closures, reopened cells Hive no longer watches, pull
// requests closed unmerged, and watches Hive cannot check. A queen that was
// dormant or replaced finds them here.
export function externalWatchAttention(rt, cell, now = Date.now()) {
  const doc = rt.metadata.read();
  const beads = rt.snapshots.graph.beads;
  const ids = cell.rootBeadId && beads[cell.rootBeadId] ? descendantIds(beads, cell.rootBeadId) : new Set();
  const out = [];
  for (const [id, c] of Object.entries(doc.externalClosures || {})) {
    if (c.cellId !== cell.id || now - (c.at || 0) > RECENT_CLOSURE_MS || (c.state === 'failed' && beads[id]?.status !== 'closed' && parseWatchUrl(beads[id]?.watchUrl)?.url !== c.url)) continue;
    out.push({ kind: c.state === 'closed' ? 'closed' : `close_${c.state}`, bead_id: id, title: c.title, url: c.url, at: new Date(c.at).toISOString(), event_at: c.eventAt || undefined,
      dependents: c.dependents, notices: c.notices || {}, error: c.error || undefined });
  }
  for (const id of ids) {
    const bead = beads[id];
    const url = bead?.kind === 'external' && bead.status !== 'closed' ? parseWatchUrl(bead.watchUrl)?.url : null;
    if (!url) continue;
    if (alreadyClosedFor(doc, id, url)) {
      out.push({ kind: 'reopened', bead_id: id, title: bead.title, url, action: 'Hive closed this cell for this URL and it was reopened, so Hive no longer watches it. Set a different watch_url to watch again, clear it, or close the cell yourself.' });
      continue;
    }
    const rec = doc.externalWatches?.[id];
    if (rec?.url !== url) continue;
    if (rec.unmerged) out.push({ kind: 'closed_unmerged', bead_id: id, title: bead.title, url, closed_at: rec.unmerged.closedAt, notices: rec.unmerged.notices || {}, action: 'The watched pull request closed without merging; the cell stays open. Set a new watch_url, close it, or remove its links.' });
    if (rec.blocked) out.push({ kind: 'cannot_close', bead_id: id, title: bead.title, url, reason: rec.blocked.reason, action: 'The watched URL is met, but the cell cannot close while it waits on open cells. Resolve those, then Hive closes it on a later check.' });
    if ((rec.failures || 0) >= ALERT_AFTER_FAILURES) out.push({ kind: 'check_failing', bead_id: id, title: bead.title, url, failures: rec.failures, error: rec.error?.message, retry_at: rec.retryAt ? new Date(rec.retryAt).toISOString() : undefined, notices: rec.failureAlert?.notices || {} });
  }
  const g = doc.externalWatchGh;
  const watching = [...ids].some(id => beads[id]?.kind === 'external' && beads[id].status !== 'closed' && parseWatchUrl(beads[id].watchUrl));
  if (g && g.failures >= ALERT_AFTER_FAILURES && watching) {
    out.push({ kind: 'gh_unavailable', failures: g.failures, error: g.message, since: new Date(g.since).toISOString(), retry_at: new Date(g.retryAt).toISOString(), notices: g.alert?.notices || {} });
  }
  return out;
}

export function watchFields(rt, bead) {
  if (!bead.watchUrl) return {};
  const rec = rt.metadata.read().externalWatches?.[bead.id];
  const current = rec && rec.url === parseWatchUrl(bead.watchUrl)?.url ? rec : null;
  return {
    watch_url: bead.watchUrl,
    watch: current ? {
      state: current.state || undefined,
      checked_at: current.checkedAt ? new Date(current.checkedAt).toISOString() : undefined,
      failures: current.failures || undefined,
      error: current.error?.message || undefined,
      next_check_at: current.retryAt ? new Date(current.retryAt).toISOString() : undefined,
    } : undefined,
  };
}
