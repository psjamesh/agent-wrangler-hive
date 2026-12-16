// A cell dropped on another cluster is drawn in that cluster, with its
// colour and pattern, until the graph shows it has left its old parent. The
// saved positions and the new parent arrive on separate channels, so a
// saved move's parent is kept after its positions have settled. An unsaved
// move is never copied, so a refusal can still drop it.
const parentPending = (p, beads) => Object.entries(p.parents || {}).some(([id, { from }]) => beads?.[id] && beads[id].parentId === from);

export function settlePlacements(placements, hive) {
  const out = [];
  for (const p of placements) {
    if (p.epoch === hive.metaEpoch && (p.until === null || hive.metaVersion < p.until)) out.push(p);
    else if (p.until !== null && parentPending(p, hive.beads)) out.push(Object.keys(p.positions || {}).length ? { ...p, positions: {} } : p);
  }
  return out;
}

export function placedBeads(cellId, beads, placements) {
  let out = beads;
  for (const p of placements) {
    if (p.kind !== 'beads' || p.cellId !== cellId || !p.parents) continue;
    for (const [id, { from, to }] of Object.entries(p.parents)) {
      if (!beads[id] || beads[id].parentId !== from) continue;
      if (out === beads) out = { ...beads };
      out[id] = { ...beads[id], parentId: to };
    }
  }
  return out;
}

export function placedLayout(cellId, saved, placements) {
  const out = { ...saved };
  for (const p of placements) {
    if (p.kind !== 'beads' || p.cellId !== cellId) continue;
    for (const [id, pos] of Object.entries(p.positions)) {
      if (pos === null) delete out[id];
      else out[id] = pos;
    }
  }
  return out;
}
