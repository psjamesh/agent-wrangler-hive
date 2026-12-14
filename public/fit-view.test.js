import test from 'node:test';
import assert from 'node:assert/strict';
import { fitView, FIT_PAD, OUTLINE_STROKE } from './fit-view.js';

const SIZE = 60;
const CELL = Math.sqrt(3) * SIZE;
const PITCH_Y = 1.5 * SIZE;
const xs = [0, CELL * 10];
const box = { x: -66, y: -66, w: CELL * 10 + 132, h: PITCH_Y * 4 + 132 };
const screen = (v, x) => v.tx + x * v.k;
const oldK = (cw, ch, b, maxFit) => Math.min((cw - FIT_PAD * 2) / b.w, (ch - FIT_PAD * 2) / b.h, maxFit);

test('a width-limited fit leaves half a cell beside the outermost outline', () => {
  const cw = 500;
  const v = fitView({ cw, ch: 2000, box, xs, size: SIZE, maxFit: 2 });
  const half = (CELL / 2) * v.k;
  const reach = CELL / 2 + OUTLINE_STROKE / 2;
  assert.ok(Math.abs(screen(v, xs[0] - reach) - half) < 1e-9);
  assert.ok(Math.abs(cw - screen(v, xs[1] + reach) - half) < 1e-9);
  assert.ok(v.k > oldK(cw, 2000, box, 2));
});

test('a custom reach sets where the drawn edge is', () => {
  const cw = 500;
  const v = fitView({ cw, ch: 2000, box, xs, size: SIZE, reach: 50, maxFit: 2 });
  assert.ok(Math.abs(screen(v, -50) - (CELL / 2) * v.k) < 1e-9);
});

test('side margins never grow beyond the previous fixed padding at high zoom', () => {
  const small = { x: -66, y: -66, w: CELL * 2 + 132, h: 132 };
  const v = fitView({ cw: 596, ch: 2000, box: small, xs: [0, CELL * 2], size: SIZE, maxFit: 3 });
  assert.equal(v.k, oldK(596, 2000, small, 3));
});

test('height and maxFit limits are unchanged and the top and bottom keep their padding', () => {
  const tall = fitView({ cw: 4000, ch: 400, box, xs, size: SIZE, maxFit: 2 });
  assert.equal(tall.k, (400 - FIT_PAD * 2) / box.h);
  assert.ok(Math.abs(tall.ty + box.y * tall.k - FIT_PAD) < 1e-9);
  const capped = fitView({ cw: 4000, ch: 4000, box, xs, size: SIZE, maxFit: 0.3 });
  assert.equal(capped.k, 0.3);
});

test('the fit centres the drawn width and respects the zoom clamp', () => {
  const v = fitView({ cw: 800, ch: 2000, box, xs, size: SIZE, maxFit: 2, clamp: k => Math.max(k, 0.25) });
  assert.ok(Math.abs(screen(v, (xs[0] + xs[1]) / 2) - 400) < 1e-9);
  const tiny = fitView({ cw: 100, ch: 2000, box, xs, size: SIZE, maxFit: 2, clamp: k => Math.max(k, 0.25) });
  assert.equal(tiny.k, 0.25);
});

test('without tile positions the bounds set the width, and an unmeasured canvas has no view', () => {
  const v = fitView({ cw: 500, ch: 2000, box, size: SIZE, maxFit: 2 });
  assert.ok(Math.abs(screen(v, box.x + box.w / 2) - 250) < 1e-9);
  assert.equal(fitView({ cw: 0, ch: 400, box, xs, size: SIZE, maxFit: 2 }), null);
});
