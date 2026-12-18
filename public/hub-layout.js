import { key, neighbour, nearestFreeLandscape } from './hex-layout.js';
import { inRange, span } from './hex-search.js';

export const LAYOUT_STYLES = ['compact', 'hub'];
export const layoutStyle = (value) => (value === 'hub' ? 'hub' : 'compact');

const ring = (p) => [0, 1, 2, 3, 4, 5].map((d) => neighbour(p, d));
const dist = (a, b) => span({ q: a.q - b.q, r: a.r - b.r });
const pixel = (p) => ({ x: p.q + p.r / 2, y: p.r * Math.sqrt(3) / 2 });
const parse = (k) => { const [q, r] = k.split(',').map(Number); return { q, r }; };

const DISC = (() => {
  const out = [];
  for (let q = -3; q <= 3; q += 1) for (let r = -3; r <= 3; r += 1) if (span({ q, r }) <= 3) out.push({ q, r });
  return out;
})();

// Hub and spokes. Every cell of one top-level cluster that has no saved hex is
// placed here: each cluster's head first, beside its parent cluster's head and
// as far from other heads as it can, then its cells in a round, wide group
// around that head, away from the hub. A cell never touches another cluster's
// hexes; heads may touch only other heads. Wide spokes use the hexes beside
// the hub that a later sub-cluster would need, so one added later may have its
// head touch the fewest cells it can. Saved hexes are never moved, so when the
// rule cannot be met the cell goes where it still touches its own group, or
// else on the nearest free hex.
export function placeHubFamily({ family, parents, group, positions, occ, skip, aspect }) {
  const owner = new Map();
  for (const [id, p] of Object.entries(positions)) owner.set(key(p), group[id] || id);
  const isHeadHex = (o, k) => Boolean(positions[o]) && key(positions[o]) === k;
  const clear = (id, g, p, head) => {
    if (!inRange(p) || occ.taken(id).has(key(p))) return false;
    for (const n of ring(p)) {
      const k = key(n), o = owner.get(k);
      if (o === undefined || o === g) continue;
      if (!head || !isHeadHex(o, k)) return false;
    }
    return true;
  };
  const put = (id, g, p) => {
    positions[id] = { q: p.q, r: p.r };
    occ.claim(id, p);
    owner.set(key(p), g);
  };
  const room = (g, c, from) => {
    let n = 0;
    for (const o of DISC) {
      if (span(o) > 2) continue;
      const x = { q: c.q + o.q, r: c.r + o.r };
      if (from && dist(x, from) <= dist(c, from)) continue;
      if (owner.has(key(x)) || occ.taken(g).has(key(x))) continue;
      if (ring(x).some((nb) => owner.has(key(nb)) && key(nb) !== key(c))) continue;
      n += 1;
    }
    return n;
  };
  const crowd = (g, p) => ring(p).filter((n) => { const o = owner.get(key(n)); return o !== undefined && o !== g && o !== parents[g]; }).length;
  const pick = (options, from, g) => {
    let best = null, bestRoom = -1, bestDist = Infinity, bestCrowd = Infinity;
    for (const p of options) {
      const d = from ? dist(p, from) : 0, c = crowd(g, p), r = room(g, p, from);
      if (d < bestDist || (d === bestDist && (c < bestCrowd || (c === bestCrowd && r > bestRoom)))) { best = p; bestRoom = r; bestDist = d; bestCrowd = c; }
    }
    return best;
  };
  const familyHexes = () => family.flatMap((m) => m.filter((id) => positions[id]).map((id) => positions[id]));
  const open = (g, start, todo) => {
    const radius = todo <= 1 ? 0 : Math.min(3, Math.ceil(Math.sqrt(todo / 3)));
    const disc = DISC.filter((o) => span(o) <= radius);
    const taken = occ.taken(g);
    const blocked = { has: (k) => { const p = parse(k); return disc.some((o) => taken.has(key({ q: p.q + o.q, r: p.r + o.r }))); } };
    return nearestFreeLandscape(start, blocked, aspect);
  };

  const todoCount = family.reduce((n, m) => n + m.filter((id) => !positions[id] && !skip.has(id)).length, 0);
  for (const members of family) {
    const g = members[0];
    if (positions[g] || skip.has(g)) continue;
    const anchor = parents[g] ? positions[parents[g]] : null;
    let spot = null;
    if (anchor) {
      spot = pick(ring(anchor).filter((p) => clear(g, g, p, true)), anchor, g);
      if (!spot) {
        const near = new Map();
        for (const m of family) if (positions[m[0]]) for (const p of ring(positions[m[0]])) if (clear(g, g, p, true)) near.set(key(p), p);
        spot = pick([...near.values()], anchor, g);
      }
      if (!spot) {
        const near = new Map();
        for (const h of familyHexes()) for (const p of ring(h)) if (inRange(p) && !owner.has(key(p)) && !occ.taken(g).has(key(p))) near.set(key(p), p);
        const contacts = (p) => ring(p).filter((n) => { const k = key(n), o = owner.get(k); return o !== undefined && o !== g && !isHeadHex(o, k); }).length;
        const fewest = Math.min(...[...near.values()].map(contacts));
        spot = pick([...near.values()].filter((p) => contacts(p) === fewest), anchor, g);
      }
      if (!spot) spot = nearestFreeLandscape(anchor, occ.taken(g), aspect);
    } else {
      spot = open(g, familyHexes()[0] || { q: 0, r: 0 }, todoCount);
    }
    put(g, g, spot);
  }

  const growers = [];
  for (const members of family) {
    const g = members[0];
    const h = positions[g];
    if (!h) continue;
    const todo = members.slice(1).filter((id) => !positions[id] && !skip.has(id));
    if (!todo.length) continue;
    const subHeads = family.map((m) => m[0]).filter((id) => parents[id] === g && positions[id]).map((id) => positions[id]);
    const away = parents[g] && positions[parents[g]] ? positions[parents[g]]
      : subHeads.length ? { q: subHeads.reduce((s, p) => s + p.q, 0) / subHeads.length, r: subHeads.reduce((s, p) => s + p.r, 0) / subHeads.length } : null;
    const ray = away ? (() => { const a = pixel(away), b = pixel(h); const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1; return { b, dx: dx / len, dy: dy / len }; })() : null;
    const offRay = (p) => { if (!ray) return 0; const c = pixel(p); return Math.abs((c.x - ray.b.x) * ray.dy - (c.y - ray.b.y) * ray.dx); };
    const spread = (p) => 3 * ((p.q - h.q + (p.r - h.r) / 2) / aspect) ** 2 + 2.25 * (p.r - h.r) ** 2;
    const hubAt = parents[g] ? positions[parents[g]] : null;
    const reserved = (p) => (hubAt && ring(p).some((n) => dist(n, hubAt) === 1 && !owner.has(key(n))) ? 1 : 0);
    const mine = (p) => ring(p).filter((n) => owner.get(key(n)) === g).length;
    const near = (p) => DISC.filter((o) => span(o) === 2).filter((o) => { const x = owner.get(key({ q: p.q + o.q, r: p.r + o.r })); return x !== undefined && x !== g; }).length;
    const line = (p) => {
      const pts = [...members.filter((m) => positions[m]).map((m) => positions[m]), p];
      return pts.length >= 3 && ['q', 'r', 's'].some((axis) => new Set(pts.map((x) => (axis === 's' ? -x.q - x.r : x[axis]))).size === 1) ? 1 : 0;
    };
    const rank = (a, b) => dist(a, h) - dist(b, h)
      || mine(b) - mine(a)
      || line(a) - line(b)
      || (away ? dist(b, away) - dist(a, away) : 0)
      || near(a) - near(b)
      || reserved(a) - reserved(b)
      || (away ? offRay(a) - offRay(b) : spread(a) - spread(b))
      || a.r - b.r || a.q - b.q;
    growers.push({ g, h, members, todo, rank });
  }
  // One cell per group in turn, so every spoke starts before any grows wide.
  while (growers.some((w) => w.todo.length)) {
    for (const { g, h, members, todo, rank } of growers) {
      const id = todo.shift();
      if (!id) continue;
      const own = new Set(members.filter((m) => positions[m]).map((m) => key(positions[m])));
      const frontier = new Map();
      for (const k of own) for (const p of ring(parse(k))) if (inRange(p) && !owner.has(key(p))) frontier.set(key(p), p);
      let options = [...frontier.values()].filter((p) => clear(id, g, p, false));
      if (!options.length) options = [...frontier.values()].filter((p) => !occ.taken(id).has(key(p)));
      const spot = options.sort(rank)[0] || nearestFreeLandscape(h, occ.taken(id), aspect);
      put(id, g, spot);
    }
  }
}
