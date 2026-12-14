import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, walk } from './helpers/dom.mjs';
import { layoutCell, groupRegions } from '../public/cell-layout.js';
import { hexPath, hexTile, subPatternFills, tilePattern } from '../public/hex-grid.js';
import { toPixel } from '../public/hex-layout.js';

const SIZE = 60;

function fixture(beads, saved, hidden = new Set(), closed = null) {
  const kids = new Map();
  for (const b of beads) {
    if (!kids.has(b.parentId)) kids.set(b.parentId, []);
    kids.get(b.parentId).push({ createdAt: '', ...b });
  }
  const layout = layoutCell({ kids, rootId: 'root', saved, hidden });
  const drawn = { ...layout, positions: Object.fromEntries(Object.entries(layout.positions).filter(([id]) => !hidden.has(id))) };
  return groupRegions(drawn, SIZE, { closed });
}

const loops = (d) => d.split('M').filter(Boolean).map((part) => [...part.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]));

function crossings(loop, [x, y]) {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const [xi, yi] = loop[i];
    const [xj, yj] = loop[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const filled = (region, point) => loops(region.d).filter((loop) => crossings(loop, point)).length % 2 === 1;
const at = (q, r) => { const p = toPixel({ q, r }, SIZE); return [p.x, p.y]; };
const between = (a, b, f = 0.5) => { const [ax, ay] = at(...a); const [bx, by] = at(...b); return [ax + (bx - ax) * f, ay + (by - ay) * f]; };
const region = (regions, headId) => regions.find((o) => o.headId === headId);

const family = [
  { id: 'top', parentId: 'root', kind: 'workstream' },
  { id: 'alpha', parentId: 'top', kind: 'workstream' },
  { id: 'beta', parentId: 'top', kind: 'workstream' },
];

test('only sub-clusters get a pattern, numbered by sibling order', () => {
  const regions = fixture([...family, { id: 'a1', parentId: 'alpha' }, { id: 'b1', parentId: 'beta' }],
    { top: { q: 0, r: 0 }, alpha: { q: 3, r: 0 }, a1: { q: 4, r: 0 }, beta: { q: 0, r: 3 }, b1: { q: 1, r: 3 } });
  assert.equal(region(regions, 'top').pattern, null);
  assert.equal(region(regions, 'alpha').pattern, 0);
  assert.equal(region(regions, 'beta').pattern, 1);
  assert.match(region(regions, 'alpha').className, /^hive-ws-c\d hive-ws-shade\d$/);
});

test('a sub-cluster fills its members and the gaps between them, as one shape', () => {
  const regions = fixture([...family, { id: 'a1', parentId: 'alpha' }, { id: 'a2', parentId: 'alpha' }],
    { top: { q: 0, r: 0 }, alpha: { q: 3, r: 0 }, a1: { q: 4, r: 0 }, a2: { q: 3, r: 1 } });
  const alpha = region(regions, 'alpha');
  assert.equal(loops(alpha.d).length, 1);
  for (const p of [at(3, 0), at(4, 0), at(3, 1), between([3, 0], [4, 0]), between([4, 0], [3, 1])]) assert.ok(filled(alpha, p), String(p));
  assert.ok(!filled(alpha, at(5, 0)));
});

test('a detached island is a separate loop and the space between islands stays empty', () => {
  const regions = fixture([...family, { id: 'a1', parentId: 'alpha' }, { id: 'far', parentId: 'alpha' }],
    { top: { q: 0, r: 0 }, alpha: { q: 3, r: 0 }, a1: { q: 4, r: 0 }, far: { q: 9, r: 0 } });
  const alpha = region(regions, 'alpha');
  assert.equal(loops(alpha.d).length, 2);
  assert.ok(filled(alpha, at(9, 0)));
  for (const q of [6, 7]) assert.ok(!filled(alpha, at(q, 0)));
});

test('a hole occupied by another group stays unpatterned, gap included', () => {
  const ring = [[1, -1], [2, -1], [2, 0], [1, 1], [0, 1], [0, 0]];
  const beads = [...family, ...ring.slice(1).map((_, i) => ({ id: `r${i}`, parentId: 'alpha' })), { id: 'other', parentId: 'beta' }];
  const saved = { top: { q: 8, r: 0 }, beta: { q: 8, r: 3 }, alpha: { q: ring[0][0], r: ring[0][1] }, other: { q: 1, r: 0 } };
  ring.slice(1).forEach(([q, r], i) => { saved[`r${i}`] = { q, r }; });
  const regions = fixture(beads, saved);
  const alpha = region(regions, 'alpha');
  assert.equal(loops(alpha.d).length, 2);
  assert.ok(!filled(alpha, at(1, 0)));
  assert.ok(!filled(alpha, between([1, 0], [2, 0], 0.48)));
  assert.ok(filled(alpha, between([1, 0], [2, 0], 0.52)));
  for (const [q, r] of ring) assert.ok(filled(alpha, at(q, r)));
  assert.ok(filled(alpha, between([1, -1], [2, -1])));
  const beta = region(regions, 'beta');
  assert.ok(filled(beta, at(1, 0)));
  assert.ok(!filled(beta, at(2, 0)));
});

test('a nested sub-cluster is its own region and a hole in its parent', () => {
  const beads = [...family, { id: 'a1', parentId: 'alpha' }, { id: 'inner', parentId: 'alpha', kind: 'workstream' }, { id: 'i1', parentId: 'inner' }];
  const regions = fixture(beads, { top: { q: 0, r: 0 }, alpha: { q: 3, r: 0 }, a1: { q: 4, r: 0 }, inner: { q: 5, r: 0 }, i1: { q: 6, r: 0 } });
  const alpha = region(regions, 'alpha');
  const inner = region(regions, 'inner');
  assert.notEqual(inner.pattern, alpha.pattern);
  assert.ok(filled(alpha, at(4, 0)));
  assert.ok(!filled(alpha, at(5, 0)));
  assert.ok(filled(inner, at(5, 0)) && filled(inner, at(6, 0)));
  assert.ok(!filled(inner, at(4, 0)));
});

test('hidden cells leave no region behind', () => {
  const beads = [...family, { id: 'a1', parentId: 'alpha' }, { id: 'done', parentId: 'alpha' }, { id: 'b1', parentId: 'beta' }];
  const saved = { top: { q: 0, r: 0 }, alpha: { q: 3, r: 0 }, a1: { q: 4, r: 0 }, done: { q: 5, r: 0 }, beta: { q: 0, r: 3 }, b1: { q: 1, r: 3 } };
  const shown = region(fixture(beads, saved), 'alpha');
  assert.ok(filled(shown, at(5, 0)));
  const regions = fixture(beads, saved, new Set(['done', 'beta', 'b1']));
  assert.ok(!filled(region(regions, 'alpha'), at(5, 0)));
  assert.equal(region(regions, 'beta'), undefined);
});

test('a sub-cluster whose drawn work is all closed keeps its outline but no pattern', () => {
  const beads = [...family, { id: 'a1', parentId: 'alpha' }, { id: 'b1', parentId: 'beta' }];
  const saved = { top: { q: 0, r: 0 }, alpha: { q: 3, r: 0 }, a1: { q: 4, r: 0 }, beta: { q: 0, r: 3 }, b1: { q: 1, r: 3 } };
  const regions = fixture(beads, saved, new Set(), new Set(['alpha', 'a1', 'b1']));
  assert.equal(region(regions, 'alpha').pattern, null);
  assert.ok(region(regions, 'alpha').d);
  assert.equal(region(regions, 'beta').pattern, 1);
});

test('one shared pattern per sub-cluster colour, defined on first use', (t) => {
  installDom(t);
  const defs = document.createElementNS('', 'svg:defs');
  const fill = subPatternFills('map', defs);
  assert.equal(fill(null, 'hive-ws-c1'), null);
  assert.equal(fill(99, 'hive-ws-c1'), null);
  const a = fill(0, 'hive-ws-c1 hive-ws-shade2');
  assert.equal(fill(0, 'hive-ws-c1 hive-ws-shade2'), a);
  assert.notEqual(fill(0, 'hive-ws-c1 hive-ws-shade3'), a);
  assert.notEqual(fill(1, 'hive-ws-c1 hive-ws-shade2'), a);
  assert.equal(defs.children.length, 3);
  const [first] = defs.children;
  assert.equal(a, `url(#${first.getAttribute('id')})`);
  assert.equal(first.getAttribute('class'), 'hive-sub-pattern hive-ws-c1 hive-ws-shade2');
  assert.equal(first.getAttribute('patternUnits'), 'userSpaceOnUse');
  assert.ok(walk(first).slice(1).every((el) => /hive-pattern-(mark|line)/.test(el.getAttribute('class'))));
});

test('a tile pattern is drawn in map coordinates, so every tile shares one phase', (t) => {
  installDom(t);
  const form = hexTile(SIZE * 0.92);
  for (const [x, y] of [[0, 0], [155.9, 90], [-51.96, 270]]) {
    const tx = x.toFixed(1);
    const ty = y.toFixed(1);
    const g = tilePattern(form, 'url(#p)', tx, ty);
    assert.equal(g.getAttribute('class'), 'hive-hex-pattern');
    assert.equal(g.getAttribute('aria-hidden'), 'true');
    const [, dx, dy] = g.getAttribute('transform').match(/translate\((\S+) (\S+)\)/);
    assert.equal(Number(dx) + Number(tx), 0);
    assert.equal(Number(dy) + Number(ty), 0);
    const [path] = g.children;
    assert.equal(path.getAttribute('fill'), 'url(#p)');
    assert.equal(path.getAttribute('d'), hexPath(SIZE * 0.92, 0.14, -30, Number(tx), Number(ty)));
  }
  assert.equal(tilePattern(form, null, '0.0', '0.0'), null);
});
