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
    : ['issue', 'view', watch.url, '--json', 'state,closedAt'];
  const value = JSON.parse(await gh(args));
  const state = String(value?.state || '').toUpperCase();
  if (!['OPEN', 'CLOSED', 'MERGED'].includes(state)) throw new Error(`Unexpected state ${JSON.stringify(value?.state)} from gh.`);
  const stamp = v => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
  return { state, mergedAt: stamp(value.mergedAt), closedAt: stamp(value.closedAt) };
}

// Whether an observation means the prerequisite is met: a merged pull
// request, or a closed issue. A pull request closed unmerged is not.
export function metBy(kind, observed) {
  if (kind === 'pr') return observed.state === 'MERGED';
  return observed.state === 'CLOSED' || observed.state === 'MERGED';
}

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

const met = c => c.kind === 'pr' ? `was merged${c.eventAt ? ` at ${c.eventAt}` : ''}` : `was closed${c.eventAt ? ` at ${c.eventAt}` : ''}`;
const dependentLine = d => `${d.bead_id} "${d.title}"${d.cell_id ? ` in hive ${d.cell_id}` : ''}: ${d.ready ? 'now ready to continue' : `still waiting on ${d.waiting_on.join(', ')}`}; ${d.owner_session_id ? `holder ${d.owner_session_id}` : 'unclaimed'}`;

export function closureText(c, { holderOf = null } = {}) {
  if (holderOf) {
    return `[Hive] A prerequisite of your cell ${holderOf.bead_id} is met: external cell ${c.beadId} "${c.title}" closed automatically because ${c.url} ${met(c)}. ${holderOf.ready ? `${holderOf.bead_id} has no other open prerequisites and can continue.` : `${holderOf.bead_id} still waits on ${holderOf.waiting_on.join(', ')}.`} Re-read hive_context({ scope: "bead", bead_id: "${holderOf.bead_id}" }) before continuing.`;
  }
  return [
    `[Hive] External prerequisite ${c.beadId} "${c.title}" in hive ${c.cellId} closed automatically (outcome done) because ${c.url} ${met(c)}. The evidence is on the cell.`,
    c.dependents.length ? `It unblocked:\n${c.dependents.map(d => `- ${dependentLine(d)}`).join('\n')}` : 'No open cell was waiting on it.',
    'Holders of those cells were told too. Reopen the external cell if this closure is wrong. Do not post this to the conversation unless the human must act.',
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

  // Sends one notice per recipient, recording "sending" first so a restart
  // never repeats a delivery whose outcome it cannot know. Only a clear
  // failure is retried, a few times.
  async function notify(beadId, path, recipients, text) {
    for (const sessionId of recipients) {
      if (!active()) return;
      const key = `${beadId}:${path}:${sessionId}`;
      const receipt = rt.metadata.read().externalWatches?.[beadId]?.[path]?.notices?.[sessionId];
      if (inFlight.has(key) || (receipt && receipt.state !== 'failed') || (receipt?.attempts || 0) >= MAX_DELIVERY_ATTEMPTS) continue;
      const session = host.sessions?.get?.(sessionId);
      if (!session || session.archived || typeof host.deliver !== 'function') {
        rt.metadata.mutate(d => { const rec = d.externalWatches?.[beadId]?.[path]; if (rec) (rec.notices ||= {})[sessionId] = { state: 'skipped', at: now(), error: session?.archived ? 'Session archived.' : 'Session unavailable.' }; });
        continue;
      }
      const attempts = (receipt?.attempts || 0) + 1;
      rt.metadata.mutate(d => { const rec = d.externalWatches?.[beadId]?.[path]; if (rec) (rec.notices ||= {})[sessionId] = { state: 'sending', at: now(), attempts }; });
      inFlight.add(key);
      let result;
      try { result = await deliver(sessionId, text(sessionId)); } finally { inFlight.delete(key); }
      if (!active()) return;
      rt.metadata.mutate(d => { const rec = d.externalWatches?.[beadId]?.[path]; if (rec) rec.notices[sessionId] = { state: result.state, at: now(), attempts, ...(result.error ? { error: result.error } : {}) }; });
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

  // Settles crashed "sending" receipts as uncertain, then sends what is owed.
  async function deliverOwed() {
    rt.metadata.mutate(d => {
      for (const [beadId, rec] of Object.entries(d.externalWatches || {})) for (const path of ['closure', 'unmerged', 'failure']) {
        for (const [sid, r] of Object.entries(rec[path]?.notices || {})) if (r.state === 'sending' && !inFlight.has(`${beadId}:${path}:${sid}`)) Object.assign(r, { state: 'uncertain', error: 'Hive stopped while this notice was being sent; it may have arrived.' });
      }
    });
    for (const [beadId, rec] of Object.entries(rt.metadata.read().externalWatches || {})) {
      if (!active()) return;
      const cell = rt.metadata.cell(rec.cellId);
      if (!cell?.enabled || cell.snapshot) continue;
      if (rec.closure?.state === 'closed') {
        if (!rec.closure.recipients) {
          const recipients = closureRecipients(rec.closure);
          rt.metadata.mutate(d => { d.externalWatches[beadId].closure.recipients = [...recipients.keys()]; d.externalWatches[beadId].closure.holders = Object.fromEntries([...recipients].filter(([, dep]) => dep).map(([sid, dep]) => [sid, dep.bead_id])); });
        }
        const closure = rt.metadata.read().externalWatches[beadId].closure;
        await notify(beadId, 'closure', closure.recipients, sid => closureText(closure, { holderOf: closure.holders?.[sid] ? closure.dependents.find(dep => dep.bead_id === closure.holders[sid]) : null }));
      }
      const unmerged = rt.metadata.read().externalWatches?.[beadId]?.unmerged;
      if (unmerged && !unmerged.recipients && cell.queenSessionId) rt.metadata.mutate(d => { d.externalWatches[beadId].unmerged.recipients = [cell.queenSessionId]; });
      const owedUnmerged = rt.metadata.read().externalWatches?.[beadId]?.unmerged;
      if (owedUnmerged?.recipients) await notify(beadId, 'unmerged', owedUnmerged.recipients, () => unmergedText(owedUnmerged));
    }
  }

  function due() {
    const graph = rt.snapshots.graph;
    const doc = rt.metadata.read();
    const out = [];
    for (const cell of rt.metadata.cells()) {
      if (!cell.enabled || cell.snapshot || !cell.rootBeadId || !graph.beads[cell.rootBeadId]) continue;
      for (const id of descendantIds(graph.beads, cell.rootBeadId)) {
        const bead = graph.beads[id];
        const parsed = bead?.kind === 'external' && bead.status !== 'closed' ? parseWatchUrl(bead.watchUrl) : null;
        if (!parsed) continue;
        const rec = doc.externalWatches?.[id];
        const current = rec?.url === parsed.url ? rec : null;
        if (current?.closure && current.closure.state !== 'failed') continue;
        if (current && now() < (current.retryAt || 0)) continue;
        out.push({ beadId: id, cellId: cell.id, title: bead.title, ...parsed });
      }
    }
    out.sort((a, b) => a.beadId.localeCompare(b.beadId));
    const start = cursor ? out.findIndex(w => w.beadId > cursor) : 0;
    return start > 0 ? [...out.slice(start), ...out.slice(0, start)] : out;
  }

  // A new or changed watch URL starts a fresh record; records for cells that
  // are gone, closed by hand or no longer watched are dropped once their
  // notices are settled, except recent automatic closures kept for attention.
  function syncRecords() {
    const graph = rt.snapshots.graph;
    const at = now();
    rt.metadata.mutate(d => {
      d.externalWatches ||= {};
      for (const [id, rec] of Object.entries(d.externalWatches)) {
        const bead = graph.beads[id];
        if (rec.closure?.state === 'closed') {
          if (at - (rec.closure.at || 0) > RECENT_CLOSURE_MS && !Object.values(rec.closure.notices || {}).some(r => r.state === 'sending')) delete d.externalWatches[id];
          continue;
        }
        if (rec.closure && ['closing', 'uncertain'].includes(rec.closure.state)) continue;
        const parsed = bead && bead.kind === 'external' && bead.status !== 'closed' ? parseWatchUrl(bead.watchUrl) : null;
        if (!parsed || parsed.url !== rec.url) delete d.externalWatches[id];
      }
    });
  }

  function recordFailure(w, err) {
    const message = errorText(err);
    rt.metadata.mutate(d => {
      const rec = (d.externalWatches ||= {})[w.beadId] ||= { beadId: w.beadId, cellId: w.cellId, url: w.url, kind: w.kind };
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
      d.externalWatches ||= {};
      const rec = d.externalWatches[w.beadId] ||= { beadId: w.beadId, cellId: w.cellId, url: w.url, kind: w.kind };
      Object.assign(rec, { cellId: w.cellId, checkedAt: now(), state: observed.state, failures: 0 });
      delete rec.retryAt; delete rec.error; delete rec.failureSince; delete rec.failure;
      if (w.kind === 'pr' && observed.state === 'CLOSED') {
        if (rec.unmerged?.closedAt !== (observed.closedAt || 'unknown')) rec.unmerged = { closedAt: observed.closedAt || 'unknown', at: now(), beadId: w.beadId, cellId: w.cellId, title: w.title, url: w.url, notices: {} };
      } else if (observed.state === 'OPEN' && rec.unmerged) {
        delete rec.unmerged;
      }
      if (d.externalWatchGh) delete d.externalWatchGh;
    });
  }

  async function close(w, observed) {
    return withLock(`bead:${w.beadId}`, async () => {
      if (!usable()) return;
      const doc = rt.metadata.read();
      if (Object.values(doc.operations || {}).some(op => UNSETTLED.has(op.state) && (op.beadIds?.includes(w.beadId) || op.intent?.beadId === w.beadId))) return;
      const graph = rt.snapshots.graph;
      const blockers = openBlockers(graph, w.beadId);
      const children = Object.values(graph.beads).filter(b => b.parentId === w.beadId && b.status !== 'closed').map(b => b.id);
      if (blockers.length || children.length) {
        rt.metadata.mutate(d => { const rec = d.externalWatches[w.beadId]; if (rec) rec.blocked = { at: now(), reason: blockers.length ? `waits on ${blockers.join(', ')}` : `has open child cells ${children.join(', ')}` }; });
        return;
      }
      const eventAt = (w.kind === 'pr' ? observed.mergedAt : observed.closedAt) || observed.closedAt || null;
      const cell = rt.metadata.cell(w.cellId);
      const dependents = dependentsOf(rt, w.beadId);
      const closure = { state: 'closing', at: now(), beadId: w.beadId, cellId: w.cellId, title: w.title, url: w.url, kind: w.kind, observedState: observed.state, eventAt, dependents, notices: {} };
      rt.metadata.mutate(d => { const rec = d.externalWatches[w.beadId]; if (rec) { rec.closure = closure; delete rec.blocked; } });
      const what = w.kind === 'pr' ? 'Watched pull request merged' : 'Watched issue closed';
      const add = evidenceInput([{ kind: w.kind === 'pr' ? 'external-merged' : 'external-closed', label: what, url: w.url, detail: `${w.kind === 'pr' ? 'Merged' : 'Closed'} at ${eventAt || 'an unreported time'}; observed by Hive at ${iso()} and closed automatically.` }], ACTOR);
      const note = `Closed automatically by Hive: ${w.url} ${met({ kind: w.kind, eventAt })}.`;
      try {
        const out = await journaled(rt, { kind: 'finish', cellId: w.cellId, actor: ACTOR, summary: `Finish ${w.beadId} as done`, beadIds: [w.beadId], intent: { beadId: w.beadId, outcome: 'done' } }, async (opId, phase) => {
          await closeRecorded(rt, { cell, id: w.beadId, outcome: 'done', who: ACTOR, opId, phase, add,
            summary: b => [b.summary, note].filter(Boolean).join('\n\n'), reason: `${what}: ${w.url}`,
            verify: b => {
              if (b.kind !== 'external' || parseWatchUrl(b.watchUrl)?.url !== w.url) throw new HiveError(`${w.beadId} changed before Hive could close it.`, 'conflict');
            } });
          return { journal: { outcome: 'done', watched: w.url } };
        });
        rt.metadata.mutate(d => { const rec = d.externalWatches[w.beadId]; if (rec?.closure) Object.assign(rec.closure, { state: 'closed', opId: out.opId, at: now() }); });
        await rt.snapshots.refresh();
      } catch (err) {
        const state = ['uncertain', 'partial'].includes(err?.code) ? 'uncertain' : 'failed';
        rt.metadata.mutate(d => { const rec = d.externalWatches[w.beadId]; if (rec?.closure) Object.assign(rec.closure, { state, error: errorText(err), opId: err?.opId || null }); });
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
    const unsure = Object.entries(doc.externalWatches || {}).filter(([, rec]) => ['uncertain', 'closing'].includes(rec.closure?.state));
    const settled = unsure.filter(([id]) => graph.beads[id]?.status === 'closed' && graph.beads[id].outcome === 'done').map(([id]) => id);
    const failed = unsure.filter(([id]) => graph.beads[id]?.status !== 'closed' && !Object.values(doc.operations || {}).some(op => UNSETTLED.has(op.state) && (op.beadIds?.includes(id) || op.intent?.beadId === id))).map(([id]) => id);
    if (settled.length || failed.length) rt.metadata.mutate(d => {
      for (const id of settled) Object.assign(d.externalWatches[id].closure, { state: 'closed' });
      for (const id of failed) Object.assign(d.externalWatches[id].closure, { state: 'failed' });
    });
  }

  async function alertFailures() {
    const doc = rt.metadata.read();
    const byQueen = new Map();
    const push = (queen, entry) => { if (!byQueen.has(queen)) byQueen.set(queen, []); byQueen.get(queen).push(entry); };
    const wide = doc.externalWatchGh && doc.externalWatchGh.failures >= ALERT_AFTER_FAILURES ? doc.externalWatchGh : null;
    const graph = rt.snapshots.graph;
    for (const cell of rt.metadata.cells()) {
      if (!cell.enabled || cell.snapshot || !cell.queenSessionId || !cell.rootBeadId || !graph.beads[cell.rootBeadId]) continue;
      for (const id of descendantIds(graph.beads, cell.rootBeadId)) {
        const bead = graph.beads[id];
        const parsed = bead?.kind === 'external' && bead.status !== 'closed' ? parseWatchUrl(bead.watchUrl) : null;
        if (!parsed) continue;
        const rec = doc.externalWatches?.[id];
        if (rec?.url === parsed.url && (rec.failures || 0) >= ALERT_AFTER_FAILURES && !rec.failure) push(cell.queenSessionId, { kind: 'url', beadId: id, cellId: cell.id, title: bead.title, url: parsed.url, error: rec.error });
        if (wide && !wide.alerted?.[cell.queenSessionId]) push(cell.queenSessionId, { kind: 'wide', beadId: id, cellId: cell.id, title: bead.title, url: parsed.url });
      }
    }
    for (const [queen, entries] of byQueen) {
      if (!active()) return;
      const session = host.sessions?.get?.(queen);
      if (!session || session.archived || typeof host.deliver !== 'function') continue;
      const urls = entries.filter(e => e.kind === 'url');
      const wides = entries.filter(e => e.kind === 'wide');
      for (const [items, isWide] of [[urls, false], [wides, true]]) {
        if (!items.length) continue;
        rt.metadata.mutate(d => {
          if (isWide) (d.externalWatchGh.alerted ||= {})[queen] = { state: 'sending', at: now() };
          else for (const e of items) if (d.externalWatches[e.beadId]) d.externalWatches[e.beadId].failure = { at: now(), notices: { [queen]: { state: 'sending', at: now(), attempts: 1 } } };
        });
        const result = await deliver(queen, failureText(items, isWide ? wide : null));
        if (!active()) return;
        rt.metadata.mutate(d => {
          if (isWide) { if (d.externalWatchGh?.alerted) d.externalWatchGh.alerted[queen] = { state: result.state, at: now() }; }
          else for (const e of items) { const n = d.externalWatches[e.beadId]?.failure?.notices; if (n) n[queen] = { state: result.state, at: now(), attempts: 1, ...(result.error ? { error: result.error } : {}) }; }
        });
      }
    }
  }

  async function pass() {
    if (!usable()) return;
    syncRecords();
    settleUncertain();
    const ghBlocked = now() < (rt.metadata.read().externalWatchGh?.retryAt || 0);
    const batch = ghBlocked ? [] : due().slice(0, MAX_CHECKS_PER_PASS);
    if (batch.length) cursor = batch.at(-1).beadId;
    const results = await mapLimit(batch, CHECK_CONCURRENCY, async w => {
      if (!usable()) return null;
      try { return { w, observed: await observeWatch(gh, w) }; }
      catch (err) { return { w, err }; }
    });
    if (!usable()) return;
    let wideSeen = false;
    for (const r of results) {
      if (!r || !usable()) continue;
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
// recent automatic closures, pull requests closed unmerged, and watches Hive
// cannot check. A queen that was dormant or replaced finds them here.
export function externalWatchAttention(rt, cell, now = Date.now()) {
  const doc = rt.metadata.read();
  const beads = rt.snapshots.graph.beads;
  const out = [];
  for (const [id, rec] of Object.entries(doc.externalWatches || {})) {
    if (rec.cellId !== cell.id) continue;
    const bead = beads[id];
    if (rec.closure && now - (rec.closure.at || 0) <= RECENT_CLOSURE_MS) {
      out.push({ kind: rec.closure.state === 'closed' ? 'closed' : `close_${rec.closure.state}`, bead_id: id, title: rec.closure.title, url: rec.url, at: new Date(rec.closure.at).toISOString(), event_at: rec.closure.eventAt || undefined,
        dependents: rec.closure.dependents, notices: rec.closure.notices || {}, error: rec.closure.error || undefined });
    }
    if (rec.unmerged && bead && bead.status !== 'closed') out.push({ kind: 'closed_unmerged', bead_id: id, title: bead.title, url: rec.url, closed_at: rec.unmerged.closedAt, notices: rec.unmerged.notices || {}, action: 'The watched pull request closed without merging; the cell stays open. Set a new watch_url, close it, or remove its links.' });
    if (rec.blocked && bead && bead.status !== 'closed') out.push({ kind: 'cannot_close', bead_id: id, title: bead.title, url: rec.url, reason: rec.blocked.reason, action: 'The watched URL is met, but the cell cannot close while it waits on open cells. Resolve those, then Hive closes it on a later check.' });
    if ((rec.failures || 0) >= ALERT_AFTER_FAILURES && bead && bead.status !== 'closed') out.push({ kind: 'check_failing', bead_id: id, title: bead.title, url: rec.url, failures: rec.failures, error: rec.error?.message, retry_at: rec.retryAt ? new Date(rec.retryAt).toISOString() : undefined });
  }
  const g = doc.externalWatchGh;
  const watched = () => [...descendantIds(beads, cell.rootBeadId)].some(id => beads[id]?.kind === 'external' && beads[id].status !== 'closed' && parseWatchUrl(beads[id].watchUrl));
  if (g && g.failures >= ALERT_AFTER_FAILURES && cell.rootBeadId && watched()) {
    out.push({ kind: 'gh_unavailable', failures: g.failures, error: g.message, since: new Date(g.since).toISOString(), retry_at: new Date(g.retryAt).toISOString() });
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
