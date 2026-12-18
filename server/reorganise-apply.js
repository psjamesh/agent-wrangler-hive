import { HiveError, ensureWritable, refuseSnapshot, withLocks, journaled, moveBeads, UNSETTLED, isRunning, CATCHING_UP } from './ops.js';
import { BeadsError } from './beads.js';
import { HUMAN_ACTOR, buildGraph, descendantIds } from './bead-model.js';
import { notifyQueen } from './reviews.js';
import { safeDeliver } from './sessions.js';
import { withinGrace } from './background-delivery.js';
import { inheritedWorkerProfile, pickupConsumed } from './pickup.js';
import { RESERVED_LAUNCH_STATES } from './admission.js';
import { reorgScope, scopeFingerprint, previewBeads, livePlan, ghostId, isGhost, placedByPreview } from '../public/reorganise-plan.js';
import { drawnNow, archiveHidden } from '../public/archive-layout.js';
import { layoutBase, stackable } from '../public/layout-base.js';

export const STALE_PLAN = 'The work under this cluster changed while it was being reorganised. Nothing was changed; try again.';
const STARTING = 'A worker is about to start on a cell this proposal moves, and the move would change its worker profile. Nothing was changed; apply once that worker has started, or take the cell off automatic pickup first.';

const profileKey = (beads, bead) => {
  const { profile, template } = inheritedWorkerProfile({ beads }, bead);
  return JSON.stringify([profile, template]);
};

// A cell about to be picked up keeps the worker profile it was armed with.
function requireNotStarting(doc, beads, after, ids) {
  for (const id of ids) {
    const bead = beads[id];
    if (!bead || profileKey(beads, bead) === profileKey(after, after[id])) continue;
    const reserved = Object.values(doc.workerLaunches || {}).some((l) => l.beadId === id && RESERVED_LAUNCH_STATES.has(l.state));
    if ((bead.pickup?.armed && !pickupConsumed(doc, bead)) || reserved) throw new HiveError(STARTING, 'refused');
  }
}

function requireSettled(rt, cell, ids) {
  const busy = Object.values(rt.metadata.read().operations || {}).filter((op) => (UNSETTLED.has(op.state) || isRunning(op.id))
    && op.cellId === cell.id && (op.kind === 'create-beads' || op.kind === 'reorganise' || (op.beadIds || []).some((b) => ids.has(b))));
  if (busy.length) throw new HiveError(`Operation ${busy[0].id} (${busy[0].kind}) in this hive is not settled yet. Nothing was changed.`, 'busy');
}

function freshScope(context, headId, created = new Set()) {
  if (context.errors?.length) throw new HiveError('The Beads export is incomplete, so the reorganisation cannot be checked. Nothing was changed.', 'refused');
  const { beads } = buildGraph(context.issues);
  const scope = reorgScope(beads, headId);
  if (!scope || scope.status === 'closed') throw new HiveError(STALE_PLAN, 'stale');
  for (const id of created) {
    const b = beads[id];
    if (!b || b.parentId !== headId || b.kind !== 'workstream' || Object.values(beads).some((x) => x.parentId === id)) {
      throw new HiveError(`New cluster ${id} is not as Hive created it. Nothing else was changed.`, 'stale');
    }
  }
  return { beads, scope: { ...scope, clusters: scope.clusters.filter((c) => !created.has(c.id)) } };
}

const listTitles = (items) => items.map((x) => `"${x.title}"`).join(', ');

function describe(changes, created) {
  const parts = [];
  if (changes.creates.length) parts.push(`added ${listTitles(changes.creates)}`);
  if (changes.renames.length) parts.push(`renamed ${changes.renames.map((r) => `"${r.from}" to "${r.to}"`).join(', ')}`);
  if (changes.removes.length) parts.push(`closed ${listTitles(changes.removes)} (now empty of open work)`);
  const moved = changes.reparents.filter((r) => !r.cluster).length;
  if (moved) parts.push(`moved ${moved} cell${moved === 1 ? '' : 's'}`);
  const ids = Object.values(created).join(', ');
  return `${parts.join('; ') || 'changed nothing'}${ids ? ` (new clusters ${ids})` : ''}`;
}

function holdersOf(doc, cell, beads, ids) {
  const out = new Map();
  for (const id of ids) {
    const bead = beads[id];
    if (!bead) continue;
    const sessions = new Set();
    if (bead.assignee?.startsWith('aw:')) sessions.add(bead.assignee.slice(3));
    for (const b of doc.bindings?.[cell.id] || []) if (b.active && b.beadId === id && b.sessionId) sessions.add(b.sessionId);
    sessions.delete(cell.queenSessionId);
    for (const s of sessions) {
      if (!out.has(s)) out.set(s, []);
      out.get(s).push(id);
    }
  }
  return out;
}

// Applies one proposal. Cells and kept clusters move, clusters are renamed
// and emptied clusters close in one Beads transaction; new sub-clusters are
// created first, and deleted again if that transaction does not happen.
// Where the A/B preview drew the cells a proposal moves and the clusters it
// creates (ghost ids), worked out exactly as the map does, so Apply can save
// them there instead of letting them be placed afresh in a different order.
function previewPlaces(rt, cell, after, changes) {
  try {
    const doc = rt.metadata.read();
    const placing = placedByPreview(after, changes);
    const saved = Object.fromEntries(Object.entries(doc.beadLayout?.[cell.id] || {}).filter(([id]) => !placing.has(id)));
    const drawn = drawnNow({ beads: after, rootId: cell.rootBeadId, saved, aspect: doc.arrangeAspect?.[cell.id] ?? null, style: doc.cells?.[cell.id]?.layoutStyle ?? cell.layoutStyle, archived: doc.archived || {} });
    return Object.fromEntries([...placing].filter((id) => drawn[id]).map((id) => [id, drawn[id]]));
  } catch (err) {
    rt.log?.(`hive: working out the previewed places for ${cell.id} failed: ${err.message}`);
    return {};
  }
}

function stackedIn(rt, cell) {
  const beads = rt.snapshots.graph.beads;
  return [...descendantIds(beads, cell.rootBeadId)].filter((id) => stackable(beads[id])).slice(0, 2000);
}

function currentBase(rt, cell) {
  const doc = rt.metadata.read();
  const beads = rt.snapshots.graph.beads;
  const hidden = archiveHidden({ beads, rootId: cell.rootBeadId, archived: doc.archived || {} });
  return layoutBase({ beads, rootId: cell.rootBeadId, saved: doc.beadLayout?.[cell.id] || {}, aspect: doc.arrangeAspect?.[cell.id] ?? null, style: doc.cells?.[cell.id]?.layoutStyle ?? cell.layoutStyle, hidden: [...hidden] });
}

export async function applyReorganisation(rt, host, { cell, headId, base, plan, label = 'proposal' }) {
  ensureWritable(rt);
  refuseSnapshot(cell);
  if (cell.retired) throw new HiveError('This hive is retired. Reopen it to reorganise its work.', 'refused');
  if (!cell.enabled) throw new HiveError('This hive is off. Turn it on to reorganise its clusters.', 'refused');
  if (!rt.snapshots.hierarchyCurrent) throw new HiveError(CATCHING_UP, 'stale');
  const beads = rt.snapshots.graph.beads;
  if (!base || base.headId !== headId) throw new HiveError('This proposal belongs to another cluster.', 'invalid');
  const checked = livePlan(beads, base, plan);
  if (!checked.ok) throw new HiveError(`This proposal no longer fits the cluster: ${checked.errors.join(' ')} Nothing was changed; ask for fresh proposals.`, 'stale');
  const { scope, changes } = checked;
  const fingerprint = scopeFingerprint(scope);
  const after = previewBeads(beads, scope, checked.plan).beads;
  const movedCells = changes.reparents.filter((r) => !r.cluster).map((r) => r.id);
  const touched = new Set([headId, ...scope.clusters.map((c) => c.id), ...scope.cells.map((c) => c.id)]);
  requireNotStarting(rt.metadata.read(), beads, after, movedCells);
  requireSettled(rt, cell, touched);
  const shown = previewPlaces(rt, cell, after, changes);
  if (!changes.creates.length && !changes.renames.length && !changes.reparents.length && !changes.removes.length) {
    return { applied: false, message: 'This proposal leaves the cluster as it is. Nothing was changed.' };
  }
  const head = beads[headId];
  const reason = `superseded: Reorganised into ${headId} "${head.title}"`.slice(0, 300);
  const intent = { headId, fingerprint: fingerprint.length > 2000 ? null : fingerprint, creates: changes.creates.map((c) => c.title), moves: changes.reparents.map((r) => r.id).slice(0, 200), closes: changes.removes.map((r) => r.id) };
  const created = {};
  const out = await withLocks([...touched].map((id) => `bead:${id}`), () => journaled(rt, {
    kind: 'reorganise', cellId: cell.id, actor: HUMAN_ACTOR, summary: `Reorganise ${headId} (${label})`, beadIds: [headId, ...movedCells, ...changes.removes.map((r) => r.id)], intent,
  }, async (opId, phase) => {
    const fence = (context) => {
      const fresh = freshScope(context, headId);
      if (scopeFingerprint(fresh.scope) !== fingerprint) throw new HiveError(STALE_PLAN, 'stale');
      requireNotStarting(rt.metadata.read(), fresh.beads, after, movedCells);
    };
    if (changes.creates.length) {
      const { ids } = await rt.beads.createMany({
        nodes: changes.creates.map((c) => ({ key: c.key, title: c.title, goal: c.rationale, kind: 'workstream', issueType: 'epic', parentId: headId, cellId: cell.id })),
      }, HUMAN_ACTOR, opId, fence);
      for (const c of changes.creates) {
        if (!ids?.[c.key]) throw new BeadsError('uncertain', `Beads did not report the id of new cluster "${c.title}".`);
        created[c.key] = ids[c.key];
      }
    }
    const newIds = new Set(Object.values(created));
    const real = (id) => (isGhost(id) ? created[id.slice(ghostId('').length)] : id);
    const steps = [
      ...changes.renames.map((r) => ({ op: 'rename', id: r.id, title: r.to })),
      ...changes.reparents.map((r) => ({ op: 'move', id: r.id, from: r.from, to: real(r.to) })),
      ...changes.removes.map((r) => ({ op: 'close', id: r.id, reason })),
    ];
    try {
      await rt.beads.restructure(steps, HUMAN_ACTOR, opId, (context) => {
        const fresh = freshScope(context, headId, newIds);
        if (scopeFingerprint(fresh.scope) !== fingerprint) throw new HiveError(STALE_PLAN, 'stale');
        requireNotStarting(rt.metadata.read(), fresh.beads, after, movedCells);
      });
    } catch (err) {
      if (err?.code === 'uncertain' || !newIds.size) throw err;
      try {
        await rt.beads.deleteMany([...newIds], HUMAN_ACTOR, (context) => {
          const { beads: now } = buildGraph(context.issues);
          if ([...newIds].some((id) => Object.values(now).some((b) => b.parentId === id))) throw new HiveError('A new cluster already holds work.', 'conflict');
        });
      } catch (cleanup) {
        throw new BeadsError('partial', `Nothing was moved, renamed or closed (${err.message}), but removing the new empty cluster(s) ${[...newIds].join(', ')} failed: ${cleanup.message}. Delete them or reuse them.`);
      }
      throw err;
    }
    phase.applied = true;
    const warnings = [];
    for (const r of changes.removes) {
      try {
        await rt.beads.update(r.id, { outcome: 'superseded' }, HUMAN_ACTOR);
      } catch (err) {
        warnings.push(`${r.id} is closed, but recording its outcome failed: ${err.message}`);
      }
    }
    return { journal: { created, warnings }, warnings };
  }));
  await rt.snapshots.refresh?.();
  const clear = [...movedCells, ...changes.reparents.filter((r) => r.cluster).map((r) => r.id), ...Object.values(created)];
  const placed = Object.fromEntries(clear.map((id) => [id, null]));
  for (const [id, p] of Object.entries(shown)) {
    const realId = isGhost(id) ? created[id.slice(ghostId('').length)] : id;
    if (realId && realId in placed) placed[realId] = p;
  }
  let pinned = false;
  if (Object.values(placed).some(Boolean)) {
    try {
      moveBeads(rt, { cellId: cell.id, positions: placed, base: currentBase(rt, cell), stack: stackedIn(rt, cell) });
      pinned = true;
    } catch (err) {
      rt.log?.(`hive: keeping the previewed places after reorganising ${headId} failed: ${err.message}`);
    }
  }
  try {
    if (!pinned && clear.length) moveBeads(rt, { cellId: cell.id, positions: Object.fromEntries(clear.map((id) => [id, null])) });
  } catch (err) {
    out.warnings.push(`The map positions of moved cells could not be reset: ${err.message}`);
  }
  const what = describe(changes, created);
  const result = { applied: true, op_id: out.opId, created, rebased: checked.changed, stale: checked.stale, drift: checked.drift, changes: { creates: changes.creates.length, renames: changes.renames.length, moves: movedCells.length, closes: changes.removes.length }, warnings: out.warnings };
  const graph = rt.snapshots.graph.beads;
  const holders = holdersOf(rt.metadata.read(), cell, graph, movedCells);
  const tell = async () => {
    const missed = [];
    for (const [sessionId, ids] of holders) {
      const names = ids.map((id) => {
        const dest = graph[graph[id]?.parentId];
        return `${id} "${graph[id]?.title || id}" is now in ${dest ? `${dest.id} "${dest.title}"` : 'its new cluster'}`;
      });
      const mail = `[Hive] The human reorganised the ${headId} "${head.title}" cluster: ${names.join('; ')}. Keep going; nothing changes for this session.`;
      let sent;
      try { sent = await safeDeliver(host, sessionId, mail, rt); } catch (err) { sent = { state: 'failed', error: err.message }; }
      if (sent?.state !== 'delivered') missed.push(sessionId);
    }
    const telling = !holders.size ? '' : missed.length ? ` Telling ${missed.join(', ')} about their moved cells failed or could not be confirmed.` : ` ${holders.size === 1 ? 'The session holding a moved cell was' : `The ${holders.size} sessions holding moved cells were`} told.`;
    const note = `[Hive] The human reorganised the ${headId} "${head.title}" cluster from the map (${label}): ${what}. Claims, sessions, topics and evidence are unchanged.${telling} No action needed unless this changes your plan.`;
    let delivery;
    try { delivery = await notifyQueen(rt, host, cell, { sessionId: null }, note); } catch (err) { delivery = { state: 'failed', error: err.message }; }
    if (delivery && delivery.state !== 'delivered') rt.log?.(`hive: telling the queen about reorganising ${headId} ${delivery.state === 'uncertain' ? 'could not be confirmed' : 'failed'}: ${delivery.error || 'no result'}`);
    return delivery;
  };
  const sent = await withinGrace(rt, tell, { label: `reorganise notices for ${headId}` });
  result.delivery = sent.pending ? { state: 'pending' } : sent.value;
  return result;
}
