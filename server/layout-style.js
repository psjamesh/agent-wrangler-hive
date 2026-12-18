import { HiveError, CATCHING_UP, ensureWritable, refuseSnapshot, beadIdArg, axial } from './ops.js';
import { descendantIds } from './bead-model.js';
import { layoutCell } from '../public/cell-layout.js';
import { activeKids, archiveHidden } from '../public/archive-layout.js';
import { stackable, layoutBase } from '../public/layout-base.js';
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
// saved under the old style before the new one takes over. The map may send
// the hexes it drew for such cells (with Hide done on they can differ from
// the full layout) and the layout base it drew them on; those win, and a cell
// they leave out keeps its place in the full layout unless that hex is taken.
// Closed work may share a hex, as it does on the map.
const STALE = 'The hive changed while you were choosing a layout. Nothing was changed; try again.';

function drawnByMap(positions) {
  if (positions === undefined || positions === null) return null;
  if (typeof positions !== 'object' || Array.isArray(positions)) throw new HiveError('positions must be an object.');
  const entries = Object.entries(positions);
  if (entries.length > 2000) throw new HiveError('Too many positions.');
  return Object.fromEntries(entries.map(([id, p]) => [beadIdArg(id, 'bead id'), axial(p)]));
}

export function setLayoutStyle(rt, { cellId, value, positions, base }) {
  ensureWritable(rt);
  const cell = rt.metadata.cell(cellId);
  if (!cell) throw new HiveError('Unknown hive.');
  refuseSnapshot(cell);
  if (cell.retired) throw new HiveError('This hive is retired. Reopen it to change its layout.', 'refused');
  if (!LAYOUT_STYLES.includes(value)) throw new HiveError('Choose Compact or Hub and spokes.');
  const shown = drawnByMap(positions);
  if (shown && (typeof base !== 'string' || !base || base.length > 64)) throw new HiveError(STALE, 'stale');
  if (layoutStyle(cell.layoutStyle) === value) return { cellId, value, pinned: 0 };
  if (!rt.snapshots.hierarchyCurrent) throw new HiveError(CATCHING_UP, 'stale');
  let pinned = 0;
  rt.metadata.mutate((d) => {
    if (!rt.snapshots.hierarchyCurrent) throw new HiveError(CATCHING_UP, 'stale');
    const live = d.cells[cellId];
    const beads = rt.snapshots.graph.beads;
    if (live.rootBeadId && beads[live.rootBeadId]) {
      const saved = { ...(d.beadLayout[cellId] || {}) };
      const hidden = archiveHidden({ beads, rootId: live.rootBeadId, archived: d.archived });
      if (shown) {
        const current = layoutBase({ beads, rootId: live.rootBeadId, saved, aspect: d.arrangeAspect[cellId] ?? null, style: live.layoutStyle, hidden: [...hidden] });
        if (current !== base) throw new HiveError(STALE, 'stale');
      }
      const inCell = descendantIds(beads, live.rootBeadId);
      const taken = new Set(Object.entries(saved).filter(([id]) => inCell.has(id) && !hidden.has(id) && !stackable(beads[id])).map(([, p]) => `${p.q},${p.r}`));
      const pins = {};
      for (const [id, p] of Object.entries(shown || {})) {
        if (id === live.rootBeadId || !inCell.has(id) || hidden.has(id) || saved[id]) continue;
        const k = `${p.q},${p.r}`;
        if (taken.has(k)) throw new HiveError(STALE, 'stale');
        taken.add(k);
        pins[id] = p;
      }
      for (const [id, p] of Object.entries(drawn(beads, live, d))) {
        if (id === live.rootBeadId || saved[id] || pins[id]) continue;
        const k = `${p.q},${p.r}`;
        if (taken.has(k)) continue;
        taken.add(k);
        pins[id] = { q: p.q, r: p.r };
      }
      pinned = Object.keys(pins).length;
      if (pinned) d.beadLayout[cellId] = { ...saved, ...pins };
    }
    live.layoutStyle = value;
  });
  return { cellId, value, pinned };
}
