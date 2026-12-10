// Slot i's hue is anchor + 36i. Anchoring at background hue + 54° puts slots 8
// and 9 at ±18° from the background: the furthest any of ten evenly spaced
// hues can sit from it, and the last slots spreadSlot hands out.
const NEUTRAL_HUE = 250;
const MODE_KEY = 'hive-proto-subclusters';
const MODES = { pattern: ['hive-sub-pattern'], shade: ['hive-sub-shade'], 'pattern-shift': ['hive-sub-pattern', 'hive-sub-subtle'] };
const CLASSES = [...new Set(Object.values(MODES).flat())];

function linear(c) {
  c /= 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function oklchOf([r, g, b]) {
  const [lr, lg, lb] = [r, g, b].map(linear);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  const hue = (Math.atan2(bb, a) * 180) / Math.PI;
  return { l: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, c: Math.hypot(a, bb), h: (hue + 360) % 360 };
}

export function paletteAnchor(bg) {
  const hue = bg && bg.c >= 0.02 ? bg.h : NEUTRAL_HUE;
  return (hue + 54) % 360;
}

function backgroundOf(root) {
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--hive-ground)';
  root.append(probe);
  const colour = globalThis.getComputedStyle?.(probe).color || '';
  probe.remove();
  const rgb = colour.match(/[\d.]+/g)?.slice(0, 3).map(Number);
  return rgb?.length === 3 ? oklchOf(rgb) : null;
}

export function applyClusterPalette(root) {
  if (!root?.isConnected) return;
  root.style.setProperty('--hive-ws-anchor', `${paletteAnchor(backgroundOf(root)).toFixed(1)}deg`);
  let mode = null;
  try { mode = localStorage.getItem(MODE_KEY); } catch { }
  for (const cls of CLASSES) root.classList.toggle(cls, Boolean(MODES[mode]?.includes(cls)));
}
