const SQRT3 = Math.sqrt(3);
export const FIT_PAD = 40;
export const OUTLINE_STROKE = 4;

export function fitView({ cw, ch, box, xs = [], size, reach = (SQRT3 * size) / 2 + OUTLINE_STROKE / 2, maxFit, clamp = k => k }) {
  if (!cw || !ch) return null;
  const cell = SQRT3 * size;
  const x0 = xs.length ? Math.min(...xs) - reach : box.x;
  const x1 = xs.length ? Math.max(...xs) + reach : box.x + box.w;
  const across = Math.max(cw / (x1 - x0 + cell), (cw - FIT_PAD * 2) / box.w);
  const k = clamp(Math.min(across, (ch - FIT_PAD * 2) / box.h, maxFit));
  return { k, tx: cw / 2 - ((x0 + x1) / 2) * k, ty: ch / 2 - (box.y + box.h / 2) * k };
}
