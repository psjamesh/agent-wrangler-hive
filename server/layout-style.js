import { HiveError, CATCHING_UP, ensureWritable, refuseSnapshot } from './ops.js';
import { layoutCell } from '../public/cell-layout.js';
import { activeKids, archiveHidden } from '../public/archive-layout.js';
import { stackable } from '../public/layout-base.js';
import { LAYOUT_STYLES, layoutStyle } from '../public/hub-layout.js';

function drawn(beads, cell, doc) {
  const options = {
    kids: activeKids(beads, archiveHidden({ beads, rootId: cell.rootBeadId, archived: doc.archived })),
    rootId: cell.rootBeadId, saved: doc.beadLayout[cell.id] || {}, aspect: doc.arrangeAspect[cell.id],
    yieldIds: new Set(Object.values(beads).filter(stackable).map((b) => b.id)), style: cell.layoutStyle,
  };
  try {
    return layoutCell(options).positions;
  } catch {
    return layoutCell({ ...options, fallback: true }).positions;
  }
}

// The style decides only where Hive puts work that has no saved hex. Every
// cell drawn now keeps its hex: positions Hive was working out on the fly are
// saved under the old style before the new one takes over.
export function setLayoutStyle(rt, { cellId, value }) {
  ensureWritable(rt);
  const cell = rt.metadata.cell(cellId);
  if (!cell) throw new HiveError('Unknown hive.');
  refuseSnapshot(cell);
  if (cell.retired) throw new HiveError('This hive is retired. Reopen it to change its layout.', 'refused');
  if (!LAYOUT_STYLES.includes(value)) throw new HiveError('Choose Compact or Hub and spokes.');
  if (layoutStyle(cell.layoutStyle) === value) return { cellId, value, pinned: 0 };
  if (!rt.snapshots.hierarchyCurrent) throw new HiveError(CATCHING_UP, 'stale');
  let pinned = 0;
  rt.metadata.mutate((d) => {
    if (!rt.snapshots.hierarchyCurrent) throw new HiveError(CATCHING_UP, 'stale');
    const live = d.cells[cellId];
    const beads = rt.snapshots.graph.beads;
    if (live.rootBeadId && beads[live.rootBeadId]) {
      const saved = { ...(d.beadLayout[cellId] || {}) };
      for (const [id, p] of Object.entries(drawn(beads, live, d))) {
        if (id === live.rootBeadId || saved[id]) continue;
        saved[id] = { q: p.q, r: p.r };
        pinned += 1;
      }
      if (pinned) d.beadLayout[cellId] = saved;
    }
    live.layoutStyle = value;
  });
  return { cellId, value, pinned };
}
