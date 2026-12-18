// The hexes the map last drew for cells with no saved place, with the layout
// base they were drawn on, so a layout change can keep them exactly there.
const drawn = new WeakMap();

export function rememberDrawn(ui, cellId, value) {
  if (value) drawn.set(ui, { cellId, ...value });
  else if (drawn.get(ui)?.cellId === cellId) drawn.delete(ui);
}

export function drawnFor(ui, cellId) {
  const d = drawn.get(ui);
  return d?.cellId === cellId ? d : null;
}
