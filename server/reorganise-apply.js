import { isDeepStrictEqual } from 'node:util';
import { HiveError, ensureWritable, refuseSnapshot, withLocks, journaled, moveBeads, UNSETTLED, isRunning, needsSettling, CATCHING_UP } from './ops.js';
import { BeadsError } from './beads.js';
import { HUMAN_ACTOR, buildGraph, descendantIds } from './bead-model.js';
import { notifyQueen } from './reviews.js';
import { safeDeliver } from './sessions.js';
import { withinGrace } from './background-delivery.js';
import { inheritedWorkerProfile, pickupConsumed } from './pickup.js';
import { RESERVED_LAUNCH_STATES } from './admission.js';
import { reorgScope, scopeFingerprint, previewBeads, livePlan, newClusterId, isNewCluster, placedByPreview } from '../public/reorganise-plan.js';
import { reorganisedPlaces, archiveHidden } from '../public/archive-layout.js';
import { layoutBase, stackable } from '../public/layout-base.js';

export const STALE_PLAN = 'The work under this cluster changed while it was being reorganised. Nothing was changed; try again.';
const STARTING = 'A worker is about to start on a cell this proposal moves, and the move would change its worker profile. Nothing was changed; apply once that worker has started, or take the cell off automatic pickup first.';

const profileKey = (beads, bead) => {
  const { profile, template, auto } = inheritedWorkerProfile({ beads }, bead);
  return JSON.stringify([profile, template, auto]);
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

function freshScope(context, headId, created = new Map()) {
  if (context.errors?.length) throw new HiveError('The Beads export is incomplete, so the reorganisation cannot be checked. Nothing was changed.', 'refused');
  const { beads } = buildGraph(context.issues);
  const scope = reorgScope(beads, headId);
  if (!scope || scope.status === 'closed') throw new HiveError(STALE_PLAN, 'stale');
  for (const [id, parent] of created) {
    const b = beads[id];
    if (!b || b.parentId !== parent || b.kind !== 'workstream' || b.status !== 'open' ||
        Object.values(beads).some((x) => x.parentId === id && !created.has(x.id))) {
      throw new HiveError(`New cluster ${id} changed while applying. Nothing else was changed.`, 'stale');
    }
  }
  return { beads, scope: { ...scope, clusters: scope.clusters.filter((c) => !created.has(c.id)) } };
}

const listTitles = (items) => items.map((x) => `"${x.title}"`).join(', ');

function describe(changes, created) {
  const parts = [];
  if (changes.creates.length) parts.push(`added ${listTitles(changes.creates)}`);
  if (changes.renames.length) parts.push(`renamed ${changes.renames.map((r) => `"${r.from}" to "${r.to}"`).join(', ')}`);
  if (changes.removes.length) parts.push(`merged ${listTitles(changes.removes)}`);
  const nested = changes.reparents.filter((r) => r.cluster).length;
  if (nested) parts.push(`moved ${nested} cluster${nested === 1 ? '' : 's'}`);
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

const CONFIG = ['workerProfile', 'briefTemplate', 'auto', 'profileBoundary'];
const same = isDeepStrictEqual;

function pickupUpdates(beads, changes) {
  const entries = new Map();
  const transferred = new Map();
  for (const r of changes.reparents.filter((r) => r.cluster)) {
    const { profile, template, auto } = inheritedWorkerProfile({ beads }, { parentId: r.id });
    entries.set(r.id, { ...beads[r.id].pickup, workerProfile: profile, briefTemplate: template, auto, profileBoundary: true });
  }
  for (const { id, to } of changes.removes) {
    const source = { ...beads[id].pickup };
    const target = entries.get(to) || { ...beads[to]?.pickup };
    if (!transferred.has(to)) transferred.set(to, new Map());
    const settings = transferred.get(to);
    for (const key of CONFIG) {
      if (!Object.hasOwn(source, key)) continue;
      if (settings.has(key) && !same(settings.get(key), source[key])) {
        throw new HiveError('These merges send conflicting pickup settings to the same cluster. Review the merges separately.', 'invalid');
      }
      settings.set(key, source[key]);
      target[key] = source[key];
      delete source[key];
    }
    if (settings.size) entries.set(to, target);
    if (!same(source, beads[id].pickup || {})) entries.set(id, source);
  }
  return [...entries].map(([id, pickup]) => ({ id, before: beads[id]?.pickup || {}, pickup }))
    .filter((p) => !same(p.before, p.pickup));
}

function moveTopicAnchors(doc, cellId, merges) {
  const targets = new Map(merges.map(({ id, to }) => [id, to]));
  for (const thread of Object.values(doc.threads?.[cellId] || {})) {
    if (targets.has(thread.beadId)) thread.beadId = targets.get(thread.beadId);
  }
}

async function savePickupUpdates(rt, updates) {
  for (const { id, before, pickup } of updates) {
    const skip = new HiveError('Pickup settings already saved.', 'already-saved');
    try {
      await rt.beads.update(id, { pickup }, HUMAN_ACTOR, (context) => {
        const { beads } = buildGraph(context.issues);
        const current = beads[id];
        if (context.errors?.length || !current) throw new HiveError('Could not verify the cluster pickup settings.', 'stale');
        if (same(current.pickup || {}, pickup)) throw skip;
        if (!same(current.pickup || {}, before)) throw new HiveError(`Pickup settings for ${id} changed while applying.`, 'stale');
      });
    } catch (err) {
      if (err !== skip) throw err;
    }
  }
}

async function recordMergeOutcomes(rt, merges) {
  const warnings = [];
  for (const { id } of merges) {
    try {
      await rt.beads.update(id, { outcome: 'superseded' }, HUMAN_ACTOR, (context) => {
        const b = buildGraph(context.issues).beads[id];
        if (context.errors?.length || b?.status !== 'closed') throw new HiveError('The merged source is no longer closed.', 'stale');
      });
    } catch (err) {
      warnings.push(`${id} was merged, but recording its outcome failed: ${err.message}`);
    }
  }
  return warnings;
}

function hasRestructured(beads, steps) {
  return steps.every((s) => {
    const b = beads[s.id];
    if (s.op === 'rename') return b?.title === s.title;
    if (s.op === 'move') return b?.parentId === s.to;
    return b?.status === 'closed' && b.closeReason === s.reason;
  });
}

export async function recoverReorganiseSettings(rt) {
  const ops = Object.values(rt.metadata.read().operations || {}).filter((op) =>
    op.kind === 'reorganise' && op.followup && needsSettling(op));
  for (const op of ops) {
    const { pickup, merges, steps } = op.followup;
    await withLocks([rt.metadata.cell(op.cellId)?.rootBeadId || op.intent.headId, op.intent.headId, ...pickup.map((p) => p.id)].map((id) => `bead:${id}`), async () => {
      if (!needsSettling(rt.metadata.read().operations[op.id])) return;
      try {
        const graph = await rt.beads.loadSnapshot({ all: true });
        if (!hasRestructured(graph.beads, steps)) return;
        await savePickupUpdates(rt, pickup);
        const warnings = await recordMergeOutcomes(rt, merges);
        rt.metadata.mutate((d) => {
          moveTopicAnchors(d, op.cellId, merges);
          Object.assign(d.operations[op.id], { state: 'applied', updatedAt: Date.now(), result: { recovered: true, warnings } });
          delete d.operations[op.id].followup;
        });
        rt.snapshots.invalidate();
      } catch (err) {
        rt.log?.(`hive: settling organise settings for ${op.id} failed: ${err.message}`);
      }
    });
  }
}

function previewPlaces(rt, cell, after, placing) {
  try {
    const doc = rt.metadata.read();
    const saved = Object.fromEntries(Object.entries(doc.beadLayout?.[cell.id] || {}).filter(([id]) => !placing.has(id)));
    return reorganisedPlaces({ beads: after, rootId: cell.rootBeadId, saved, aspect: doc.arrangeAspect?.[cell.id] ?? null, style: doc.cells?.[cell.id]?.layoutStyle ?? cell.layoutStyle, archived: doc.archived || {}, ids: placing });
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
  const updates = pickupUpdates(beads, changes);
  const after = previewBeads(beads, changes);
  for (const p of updates) if (after[p.id]) after[p.id] = { ...after[p.id], pickup: p.pickup };
  const movedCells = changes.reparents.filter((r) => !r.cluster).map((r) => r.id);
  const affected = scope.cells.map((c) => c.id);
  const touched = new Set([cell.rootBeadId, headId, ...scope.clusters.map((c) => c.id), ...affected]);
  for (let at = beads[beads[headId].parentId]; at && !touched.has(at.id); at = beads[at.parentId]) touched.add(at.id);
  requireNotStarting(rt.metadata.read(), beads, after, affected);
  const placing = placedByPreview(after, changes);
  const shown = previewPlaces(rt, cell, after, placing);
  if (!changes.creates.length && !changes.renames.length && !changes.reparents.length && !changes.removes.length) {
    return { applied: false, message: 'This proposal leaves the layout as it is. Nothing was changed.' };
  }
  const head = beads[headId];
  const intent = { headId, creates: changes.creates.map((c) => c.title), moves: changes.reparents.map((r) => r.id), closes: changes.removes.map((r) => r.id), pickup: updates.length > 0 };
  const created = Object.create(null);
  const real = (id) => isNewCluster(id) ? created[id.slice(newClusterId('').length)] : id;
  let outOpId;
  const out = await withLocks([...touched].map((id) => `bead:${id}`), () => {
    requireSettled(rt, cell, touched);
    return journaled(rt, {
      kind: 'reorganise', cellId: cell.id, actor: HUMAN_ACTOR, summary: `Reorganise ${headId} (${label})`,
      beadIds: [headId, ...movedCells, ...changes.removes.map((r) => r.id)], intent,
      onApplied: (d) => {
        moveTopicAnchors(d, cell.id, changes.removes.map((r) => ({ id: r.id, to: real(r.to) })));
        delete d.operations[outOpId].followup;
      },
    }, async (opId, phase) => {
      outOpId = opId;
      const expected = new Map();
      const fence = (context) => {
        const fresh = freshScope(context, headId, expected);
        const existing = { ...fresh.beads };
        for (const id of expected.keys()) delete existing[id];
        if (scopeFingerprint(fresh.scope) !== fingerprint || !same(updates, pickupUpdates(existing, changes))) throw new HiveError(STALE_PLAN, 'stale');
        const freshAfter = previewBeads(existing, changes);
        for (const p of updates) if (freshAfter[p.id]) freshAfter[p.id] = { ...freshAfter[p.id], pickup: p.pickup };
        requireNotStarting(rt.metadata.read(), fresh.beads, freshAfter, affected);
      };
      if (changes.creates.length) {
        const { ids } = await rt.beads.createMany({
          nodes: changes.creates.map((c) => ({
            key: c.key, title: c.title, goal: c.rationale, kind: 'workstream', issueType: 'epic', cellId: cell.id,
            ...(isNewCluster(c.parent) ? { parentKey: c.parent.slice(newClusterId('').length) } : { parentId: c.parent }),
          })),
        }, HUMAN_ACTOR, opId, fence);
        for (const c of changes.creates) {
          if (!ids?.[c.key]) throw new BeadsError('uncertain', `Beads did not report the id of new cluster "${c.title}".`);
          created[c.key] = ids[c.key];
        }
        for (const c of changes.creates) expected.set(real(c.id), real(c.parent));
      }
      const pickup = updates.map((p) => ({ ...p, id: real(p.id) }));
      const merges = changes.removes.map((r) => ({ id: r.id, to: real(r.to) }));
      const steps = [
        ...changes.renames.map((r) => ({ op: 'rename', id: r.id, title: r.to })),
        ...changes.reparents.map((r) => ({ op: 'move', id: r.id, from: r.from, to: real(r.to) })),
        ...changes.removes.map((r) => ({ op: 'close', id: r.id, reason: `superseded: Merged into ${real(r.to)} (${opId})` })),
      ];
      try {
        if (pickup.length || merges.length) {
          rt.metadata.mutate((d) => { d.operations[opId].followup = { pickup, merges, steps }; });
        }
        if (steps.length) await rt.beads.restructure(steps, HUMAN_ACTOR, opId, fence);
      } catch (err) {
        if (err?.code === 'uncertain') throw err;
        if (pickup.length || merges.length) rt.metadata.mutate((d) => { delete d.operations[opId].followup; });
        if (!expected.size) throw err;
        try {
          await rt.beads.deleteMany([...expected.keys()].reverse(), HUMAN_ACTOR, (context) => {
            const { beads: now } = buildGraph(context.issues);
            if (context.errors?.length || Object.values(now).some((b) => expected.has(b.parentId) && !expected.has(b.id)) ||
                context.neighbours?.some((n) => !expected.has(n.issue.id) && (n.direction === 'up' || n.type !== 'parent-child'))) throw new HiveError('A new cluster may already hold work.', 'conflict');
            for (const [id, parent] of expected) if (now[id]?.parentId !== parent) throw new HiveError('A new cluster changed after creation.', 'conflict');
          });
        } catch (cleanup) {
          throw new BeadsError('partial', `No work was moved, but cleaning up new clusters failed: ${cleanup.message}`);
        }
        throw err;
      }
      phase.applied = true;
      await savePickupUpdates(rt, pickup);
      const warnings = await recordMergeOutcomes(rt, merges);
      return { journal: { created, warnings }, warnings };
    });
  });
  await rt.snapshots.refresh?.();
  const clear = [...placing].map(real).filter(Boolean);
  const placed = Object.fromEntries(clear.map((id) => [id, null]));
  for (const [id, p] of Object.entries(shown)) {
    if (real(id) && real(id) in placed) placed[real(id)] = p;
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
  const result = { applied: true, op_id: out.opId, created, rebased: checked.changed, stale: checked.stale, drift: checked.drift, changes: { creates: changes.creates.length, renames: changes.renames.length, nests: changes.reparents.filter((r) => r.cluster).length, moves: movedCells.length, closes: changes.removes.length }, warnings: out.warnings };
  const graph = rt.snapshots.graph.beads;
  const holders = holdersOf(rt.metadata.read(), cell, graph, movedCells);
  const tell = async () => {
    const missed = [];
    for (const [sessionId, ids] of holders) {
      const names = ids.map((id) => {
        const dest = graph[graph[id]?.parentId];
        return `${id} "${graph[id]?.title || id}" is now in ${dest ? `${dest.id} "${dest.title}"` : 'its new cluster'}`;
      });
      const mail = `[Hive] The human reorganised the ${headId} "${head.title}" ${scope.wholeHive ? 'hive' : 'cluster'}: ${names.join('; ')}. Keep going; nothing changes for this session.`;
      let sent;
      try { sent = await safeDeliver(host, sessionId, mail, rt); } catch (err) { sent = { state: 'failed', error: err.message }; }
      if (sent?.state !== 'delivered') missed.push(sessionId);
    }
    const telling = !holders.size ? '' : missed.length ? ` Telling ${missed.join(', ')} about their moved cells failed or could not be confirmed.` : ` ${holders.size === 1 ? 'The session holding a moved cell was' : `The ${holders.size} sessions holding moved cells were`} told.`;
    const note = `[Hive] The human reorganised the ${headId} "${head.title}" ${scope.wholeHive ? 'hive' : 'cluster'} from the map (${label}): ${what}. Claims, sessions and evidence are preserved.${telling} No action needed unless this changes your plan.`;
    let delivery;
    try { delivery = await notifyQueen(rt, host, cell, { sessionId: null }, note); } catch (err) { delivery = { state: 'failed', error: err.message }; }
    if (delivery && delivery.state !== 'delivered') rt.log?.(`hive: telling the queen about reorganising ${headId} ${delivery.state === 'uncertain' ? 'could not be confirmed' : 'failed'}: ${delivery.error || 'no result'}`);
    return delivery;
  };
  const sent = await withinGrace(rt, tell, { label: `reorganise notices for ${headId}` });
  result.delivery = sent.pending ? { state: 'pending' } : sent.value;
  return result;
}
