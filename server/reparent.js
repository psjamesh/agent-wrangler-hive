import { HiveError, beadIdArg, ensureWritable, refuseSnapshot, updateBead, moveBeads, CATCHING_UP } from './ops.js';
import { descendantIds } from './bead-model.js';
import { notifyQueen } from './reviews.js';
import { layoutBase } from '../public/layout-base.js';
import { archiveHidden } from '../public/archive-layout.js';

const HELD = 'A worker is holding this cell, so it can\'t move to another cluster until its claim is released.';

function topCluster(beads, rootId, id) {
  let at = beads[id];
  while (at && at.parentId && at.parentId !== rootId) at = beads[at.parentId];
  return at || null;
}

function currentBase(rt, cell) {
  const doc = rt.metadata.read();
  const beads = rt.snapshots.graph.beads;
  const hidden = archiveHidden({ beads, rootId: cell.rootBeadId, archived: doc.archived });
  return layoutBase({ beads, rootId: cell.rootBeadId, saved: doc.beadLayout?.[cell.id] || {}, aspect: doc.arrangeAspect?.[cell.id] ?? null, hidden: [...hidden] });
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
  const inHive = descendantIds(beads, cell.rootBeadId);
  const bead = beads[id];
  if (!bead || id === cell.rootBeadId || !inHive.has(id)) throw new HiveError(`${id} is not a cell in this hive any more. Nothing was moved.`, 'stale');
  if (!beads[dest] || !inHive.has(dest)) throw new HiveError('That cluster is not in this hive any more. Nothing was moved.', 'stale');
  if (beads[dest].kind !== 'workstream') throw new HiveError('Cells move only into a cluster.', 'refused');
  if (beads[dest].status === 'closed') throw new HiveError('That cluster is closed. Reopen it before moving work into it.', 'refused');
  if (bead.kind === 'workstream' || Object.values(beads).some((b) => b.parentId === id)) throw new HiveError('Only single cells move between clusters. Drag a cluster by its heading to rearrange it.', 'refused');
  if (bead.assignee) throw new HiveError(HELD, 'refused');
  if (bead.parentId === dest) return { beadId: id, parentId: dest, moved: false };
  if (typeof base !== 'string' || base !== currentBase(rt, cell)) throw new HiveError('The hive changed while you were moving. Nothing was moved; try again.', 'stale');
  const from = beads[bead.parentId];
  const actor = { sessionId: null, role: 'human', cell, cells: [{ cell, role: 'human' }] };
  const out = await updateBead(rt, actor, { bead_id: id, parent_id: dest, expected_updated_at: expectedUpdatedAt });
  await rt.snapshots.refresh?.();
  const result = { beadId: id, parentId: dest, moved: true, op_id: out.op_id };
  try {
    Object.assign(result, moveBeads(rt, { cellId: cell.id, positions: positions || {}, base: currentBase(rt, cell), stack }));
  } catch (err) {
    rt.log?.(`hive: placing ${id} after moving it to ${dest} failed: ${err.message}`);
    try { moveBeads(rt, { cellId: cell.id, positions: { [id]: null } }); } catch { }
    result.warning = 'Moved. Its place on the map could not be kept, so Hive placed it beside its new cluster.';
  }
  const graph = rt.snapshots.graph.beads;
  const top = topCluster(graph, cell.rootBeadId, dest);
  const across = topCluster(beads, cell.rootBeadId, bead.parentId)?.id !== top?.id;
  const name = (b, fallback) => b ? `${b.id} "${b.title}"` : fallback;
  const note = `[Hive] The human moved ${name(bead)} on the map from ${name(from, 'the hive goal')} to ${name(graph[dest] || beads[dest])}${across ? `, in another cluster${top && top.id !== dest ? ` (${name(top)})` : ''}. It now uses that cluster's worker profile` : ''}. No action needed unless this changes its plan.`;
  try { result.delivery = await notifyQueen(rt, host, cell, actor, note); } catch (err) { result.delivery = { state: 'failed', error: err.message }; }
  return result;
}
