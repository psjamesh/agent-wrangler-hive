import { HiveError, beadIdArg, ensureWritable, refuseSnapshot, updateBead, moveBeads, CATCHING_UP } from './ops.js';
import { descendantIds } from './bead-model.js';
import { notifyQueen } from './reviews.js';
import { withinGrace } from './background-delivery.js';
import { safeDeliver } from './sessions.js';
import { inheritedWorkerProfile, pickupConsumed } from './pickup.js';
import { RESERVED_LAUNCH_STATES } from './admission.js';
import { layoutBase } from '../public/layout-base.js';
import { archiveHidden } from '../public/archive-layout.js';

const STARTING = 'A worker is about to start on this cell with its current cluster\'s worker profile. Move it once that worker has started, or take the cell off automatic pickup first.';

function topCluster(beads, rootId, id) {
  let at = beads[id];
  while (at && at.parentId && at.parentId !== rootId) at = beads[at.parentId];
  return at || null;
}

function baseOf(beads, cell, doc = {}) {
  const hidden = archiveHidden({ beads, rootId: cell.rootBeadId, archived: doc.archived });
  return layoutBase({ beads, rootId: cell.rootBeadId, saved: doc.beadLayout?.[cell.id] || {}, aspect: doc.arrangeAspect?.[cell.id] ?? null, style: doc.cells?.[cell.id]?.layoutStyle, hidden: [...hidden] });
}

function ancestry(beads, id) {
  const chain = [];
  for (let at = beads[id]; at && !chain.includes(at.id); at = beads[at.parentId]) chain.push(at.id);
  return chain.join('>');
}

const currentBase = (rt, cell) => baseOf(rt.snapshots.graph.beads, cell, rt.metadata.read());

function requireMovable(beads, rootId, id, dest) {
  const inHive = descendantIds(beads, rootId);
  const bead = beads[id];
  if (!bead || id === rootId || !inHive.has(id)) throw new HiveError(`${id} is not a cell in this hive any more. Nothing was moved.`, 'stale');
  if (!beads[dest] || !inHive.has(dest)) throw new HiveError('That cluster is not in this hive any more. Nothing was moved.', 'stale');
  if (beads[dest].kind !== 'workstream') throw new HiveError('Cells move only into a cluster.', 'refused');
  if (beads[dest].status === 'closed') throw new HiveError('That cluster is closed. Reopen it before moving work into it.', 'refused');
  if (bead.kind === 'workstream' || Object.values(beads).some((b) => b.parentId === id)) throw new HiveError('Only single cells move between clusters. Drag a cluster by its heading to rearrange it.', 'refused');
  return bead;
}

function profileOf(beads, bead) {
  const { profile, template } = inheritedWorkerProfile({ beads }, bead);
  return JSON.stringify([profile, template]);
}

function requireNotStarting(doc, beads, bead, dest) {
  if (profileOf(beads, bead) === profileOf(beads, { ...bead, parentId: dest })) return;
  const reserved = Object.values(doc.workerLaunches || {}).some((l) => l.beadId === bead.id && RESERVED_LAUNCH_STATES.has(l.state));
  if ((bead.pickup?.armed && !pickupConsumed(doc, bead)) || reserved) throw new HiveError(STARTING, 'refused');
}

function profileWords(beads, bead) {
  if (bead.pickup?.workerProfile) return 'It keeps its own worker profile.';
  return inheritedWorkerProfile({ beads }, bead).profile ? 'Workers launched on it from now on use that cluster\'s worker profile.' : 'That cluster has no worker profile.';
}

function holders(doc, cell, bead) {
  const ids = new Set();
  if (bead.assignee?.startsWith('aw:')) ids.add(bead.assignee.slice(3));
  for (const b of doc.bindings?.[cell.id] || []) if (b.active && b.beadId === bead.id && b.sessionId) ids.add(b.sessionId);
  ids.delete(cell.queenSessionId);
  return [...ids];
}

// The human dragged a cell onto another cluster on the map: reparent it as
// the human through the ordinary update, then save where it was dropped.
export async function reparentBead(rt, host, { cellId, beadId, parentId, expectedUpdatedAt, positions, base, stack }) {
  ensureWritable(rt);
  const cell = rt.metadata.cell(cellId);
  if (!cell) throw new HiveError('Unknown hive.');
  refuseSnapshot(cell);
  if (cell.retired) throw new HiveError('This hive is retired. Reopen it to move its work.', 'refused');
  if (!cell.enabled) throw new HiveError('This hive is off. Turn it on to move its cells.', 'refused');
  const id = beadIdArg(beadId, 'beadId');
  const dest = beadIdArg(parentId, 'parentId');
  if (typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt) throw new HiveError('The cell\'s revision is missing. Reload Hive and move it again.', 'stale');
  if (!rt.snapshots.hierarchyCurrent) throw new HiveError(CATCHING_UP, 'stale');
  const beads = rt.snapshots.graph.beads;
  const bead = requireMovable(beads, cell.rootBeadId, id, dest);
  if (bead.parentId === dest) return { beadId: id, parentId: dest, moved: false };
  const doc = rt.metadata.read();
  requireNotStarting(doc, beads, bead, dest);
  if (typeof base !== 'string' || base !== baseOf(beads, cell, doc)) throw new HiveError('The hive changed while you were moving. Nothing was moved; try again.', 'stale');
  const planned = baseOf({ ...beads, [id]: { ...bead, parentId: dest } }, cell, doc);
  const seen = { from: ancestry(beads, bead.parentId), to: ancestry(beads, dest) };
  const preflight = (graph) => {
    const current = requireMovable(graph.beads, cell.rootBeadId, id, dest);
    if (ancestry(graph.beads, current.parentId) !== seen.from || ancestry(graph.beads, dest) !== seen.to) throw new HiveError('The clusters changed while you were moving. Nothing was moved; try again.', 'stale');
    requireNotStarting(rt.metadata.read(), graph.beads, current, dest);
  };
  const from = beads[bead.parentId];
  const actor = { sessionId: null, role: 'human', cell, cells: [{ cell, role: 'human' }] };
  let out;
  try {
    out = await updateBead(rt, actor, { bead_id: id, parent_id: dest, expected_updated_at: expectedUpdatedAt }, { preflight });
  } catch (err) {
    if (err?.code === 'conflict') throw new HiveError('That cell changed while you were moving it. Nothing was moved; try again.', 'stale');
    throw err;
  }
  await rt.snapshots.refresh?.();
  const result = { beadId: id, parentId: dest, moved: true, op_id: out.op_id };
  try {
    if (currentBase(rt, cell) !== planned) throw new Error('the layout changed during the move');
    const saved = moveBeads(rt, { cellId: cell.id, positions: positions || {}, base: planned, stack });
    Object.assign(result, { metaEpoch: saved.metaEpoch, metaVersion: saved.metaVersion });
  } catch (err) {
    rt.log?.(`hive: placing ${id} after moving it to ${dest} failed: ${err.message}`);
    try { moveBeads(rt, { cellId: cell.id, positions: { [id]: null } }); } catch { }
    result.warning = 'Moved. Its place on the map could not be kept, so Hive placed it beside its new cluster.';
  }
  const graph = rt.snapshots.graph.beads;
  const top = topCluster(graph, cell.rootBeadId, dest);
  const across = topCluster(beads, cell.rootBeadId, bead.parentId)?.id !== top?.id;
  const name = (b, fallback) => b ? `${b.id} "${b.title}"` : fallback;
  const moved = graph[id] || { ...bead, parentId: dest };
  const where = `${name(graph[dest] || beads[dest])}${top && top.id !== dest ? `, in the ${name(top)} cluster` : ''}`;
  const told = holders(rt.metadata.read(), cell, moved);
  const profile = profileOf(beads, bead) !== profileOf(graph, moved) ? ` ${profileWords(graph, moved)}` : '';
  const mail = `[Hive] The human moved your cell ${name(bead)} on the map to ${where}. Keep going; nothing changes for this session.${profile}`;
  const tell = async () => {
    const missed = [];
    for (const sessionId of told) {
      let out;
      try { out = await safeDeliver(host, sessionId, mail, rt, { type: 'info' }); } catch (err) { out = { state: 'failed', error: err.message }; }
      if (out?.state === 'delivered') continue;
      missed.push(sessionId);
      rt.log?.(`hive: telling ${sessionId} that ${id} moved ${out?.state === 'uncertain' ? 'could not be confirmed' : 'failed'}: ${out?.error || 'no result'}`);
    }
    const sessions = told.length === 1 ? 'Its session was told.' : `Its ${told.length} sessions were told.`;
    const telling = !told.length ? '' : missed.length ? ` Telling ${missed.join(', ')} about the move failed or could not be confirmed${missed.length < told.length ? `; ${told.length - missed.length} of ${told.length} sessions were told` : ''}.` : ` ${sessions}`;
    const note = `[Hive] The human moved ${name(bead)} on the map from ${name(from, 'the hive goal')} to ${name(graph[dest] || beads[dest])}${across ? `, in another cluster${top && top.id !== dest ? ` (${name(top)})` : ''}` : ''}.${profile}${telling} No action needed unless this changes its plan.`;
    let delivery;
    try { delivery = await notifyQueen(rt, host, cell, actor, note, { type: missed.length ? 'action' : 'info' }); } catch (err) { delivery = { state: 'failed', error: err.message }; }
    if (delivery && delivery.state !== 'delivered') rt.log?.(`hive: telling the queen that ${id} moved ${delivery.state === 'uncertain' ? 'could not be confirmed' : 'failed'}: ${delivery.error || 'no result'}`);
    return delivery;
  };
  const sent = await withinGrace(rt, tell, { label: `move notices for ${id}` });
  result.delivery = sent.pending ? { state: 'pending' } : sent.value;
  return result;
}
