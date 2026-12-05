import { cellBeadIds, statusText } from './model.js';

function cellOf(hive, beadId) {
  const seen = new Set();
  let bead = hive.beads[beadId];
  while (bead?.parentId && hive.beads[bead.parentId] && !seen.has(bead.id)) {
    seen.add(bead.id);
    bead = hive.beads[bead.parentId];
  }
  return bead ? Object.values(hive.cells || {}).find(c => c.rootBeadId === bead.id) || null : null;
}

export function beadLinkOptions({ hive = null, graph, cell, ui, ctx }) {
  hive ||= graph?.hive;
  if (!hive?.beads || !cell) return {};
  const tasks = graph?.tasks?.tasks || [];
  const seen = new Map();
  const about = id => {
    const bead = hive.beads[id];
    if (!bead) return null;
    const home = cellOf(hive, id);
    const other = home && home.id !== cell.id ? home : null;
    const hiveName = other ? tasks.find(t => t.id === other.taskId)?.name || hive.beads[other.rootBeadId]?.title || 'another hive' : null;
    return { cellId: home?.id || null, title: `${bead.title || id} · ${statusText(bead)}${hiveName ? ` · in ${hiveName}` : ''}` };
  };
  return {
    beadIds: cellBeadIds(hive, cell),
    cellId: cell.id,
    describe: id => {
      if (!seen.has(id)) seen.set(id, about(id));
      return seen.get(id);
    },
    onHighlight: (id, source) => ctx?.beadReference?.highlight?.(id, source),
    onOpen: id => {
      ui.setPane('details', { render: false });
      ui.selectBead(id);
      requestAnimationFrame(() => ctx?.beadReference?.reveal?.(id));
    },
  };
}
