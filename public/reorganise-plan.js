// Reorganising a cluster: what a proposal may say, and what it changes.
// Shared by the server, which validates and applies proposals, and the map,
// which previews them.
//
// The reorganisation covers the cluster's open work: every open work cell
// under it, at any depth, and every open cluster under it. A proposal lists
// the cluster's direct sub-clusters, each with the cells it holds; any open
// work cell it does not put in a sub-cluster is named as ungrouped and sits
// directly in the cluster. An existing cluster the proposal does not list is
// removed, and it is closed only once nothing open remains under it. Closed
// work stays where it is. Nested clusters a proposal keeps become direct
// sub-clusters.

export const MAX_SUBCLUSTERS = 6;
// Below this many open work cells a cluster is not split: a proposal has no
// sub-clusters, and any it has now are dissolved into it.
export const MIN_CELLS_TO_SPLIT = 6;
export const MIN_CELLS_PER_SUBCLUSTER = 2;
export const TITLE_MAX = 120;
export const RATIONALE_MAX = 300;
export const SUMMARY_MAX = 300;
export const GHOST_PREFIX = '~reorg:';

const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;

function childrenOf(beads) {
  const map = new Map();
  for (const b of Object.values(beads || {})) {
    if (!b?.parentId) continue;
    if (!map.has(b.parentId)) map.set(b.parentId, []);
    map.get(b.parentId).push(b);
  }
  for (const list of map.values()) list.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || a.id.localeCompare(b.id));
  return map;
}

export const isCluster = (b) => b?.kind === 'workstream';

// The open work under a cluster, in tree order.
export function reorgScope(beads, headId) {
  const head = beads?.[headId];
  if (!head || !isCluster(head)) return null;
  const kids = childrenOf(beads);
  const clusters = [];
  const cells = [];
  const seen = new Set([headId]);
  const walk = (id, depth) => {
    for (const b of kids.get(id) || []) {
      if (seen.has(b.id)) continue;
      seen.add(b.id);
      if (b.status === 'closed') continue;
      if (isCluster(b)) {
        clusters.push({ id: b.id, title: b.title || b.id, parentId: b.parentId, depth });
        walk(b.id, depth + 1);
      } else {
        cells.push({ id: b.id, title: b.title || b.id, kind: b.kind || 'work', status: b.status, parentId: b.parentId });
      }
    }
  };
  walk(headId, 1);
  return { headId, title: head.title || headId, status: head.status, clusters, cells };
}

// The facts a proposal was made against. Applying refuses when they changed.
export function scopeFingerprint(scope) {
  if (!scope) return '';
  const parts = [`head:${scope.headId}:${scope.status === 'closed' ? 'closed' : 'open'}`];
  for (const c of [...scope.clusters].sort((a, b) => a.id.localeCompare(b.id))) parts.push(`c:${c.id}:${c.parentId}:${c.title}`);
  for (const c of [...scope.cells].sort((a, b) => a.id.localeCompare(b.id))) parts.push(`w:${c.id}:${c.parentId}`);
  return parts.join('\n');
}

export const splitAllowed = (scope) => scope.cells.length >= MIN_CELLS_TO_SPLIT;

const str = (v) => (typeof v === 'string' ? v.trim() : '');

// Checks a proposal against the scope. Returns the proposal in canonical form
// with every problem found, so a model can be told all of them at once.
export function validatePlan(scope, raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['The proposal is not an object.'], plan: null };
  const summary = str(raw.summary);
  if (!summary) errors.push('The proposal needs a one-line summary.');
  else if (summary.length > SUMMARY_MAX || CONTROL.test(summary)) errors.push(`The summary must be one line of at most ${SUMMARY_MAX} characters.`);
  const list = Array.isArray(raw.clusters) ? raw.clusters : null;
  if (!list) errors.push('clusters must be a list (empty when the cluster is not split).');
  const ungrouped = Array.isArray(raw.ungrouped) ? raw.ungrouped : raw.ungrouped == null ? [] : null;
  if (!ungrouped) errors.push('ungrouped must be a list of cell ids.');
  const clusters = list || [];
  if (clusters.length > MAX_SUBCLUSTERS) errors.push(`At most ${MAX_SUBCLUSTERS} sub-clusters are allowed; this proposal has ${clusters.length}.`);
  if (clusters.length === 1) errors.push('A split needs at least two sub-clusters. Use none to keep every cell directly in the cluster.');
  if (clusters.length && !splitAllowed(scope)) errors.push(`This cluster has ${scope.cells.length} open work cell(s); it is split only from ${MIN_CELLS_TO_SPLIT}, so the proposal must have no sub-clusters.`);
  const existing = new Map(scope.clusters.map((c) => [c.id, c]));
  const cellIds = new Set(scope.cells.map((c) => c.id));
  const placed = new Map();
  const usedIds = new Set();
  const titles = new Set();
  const out = [];
  let n = 0;
  const place = (id, where) => {
    if (typeof id !== 'string' || !cellIds.has(id)) {
      errors.push(`${JSON.stringify(id)} in ${where} is not an open work cell in this cluster.`);
      return false;
    }
    if (placed.has(id)) {
      errors.push(`${id} is placed twice (${placed.get(id)} and ${where}).`);
      return false;
    }
    placed.set(id, where);
    return true;
  };
  for (const [i, c] of clusters.entries()) {
    const where = `sub-cluster ${i + 1}`;
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      errors.push(`${where} is not an object.`);
      continue;
    }
    const title = str(c.title);
    if (!title) errors.push(`${where} needs a title.`);
    else if (title.length > TITLE_MAX || CONTROL.test(title)) errors.push(`${where}'s title must be one line of at most ${TITLE_MAX} characters.`);
    else if (titles.has(title.toLowerCase())) errors.push(`Two sub-clusters are both called "${title}".`);
    titles.add(title.toLowerCase());
    const rationale = str(c.rationale);
    if (!rationale) errors.push(`${where} ("${title}") needs a one-line rationale.`);
    else if (rationale.length > RATIONALE_MAX || CONTROL.test(rationale)) errors.push(`${where}'s rationale must be one line of at most ${RATIONALE_MAX} characters.`);
    let id = null;
    if (c.id != null && c.id !== '') {
      if (typeof c.id !== 'string' || !existing.has(c.id)) errors.push(`${where} keeps ${JSON.stringify(c.id)}, which is not an open cluster in this cluster.`);
      else if (usedIds.has(c.id)) errors.push(`${c.id} is kept twice.`);
      else { id = c.id; usedIds.add(id); }
    }
    const cells = Array.isArray(c.cells) ? c.cells : null;
    if (!cells) errors.push(`${where} ("${title}") needs a list of cells.`);
    const kept = (cells || []).filter((cid) => place(cid, `"${title || where}"`));
    if (cells && cells.length < MIN_CELLS_PER_SUBCLUSTER) errors.push(`"${title || where}" holds ${cells.length} cell(s); every sub-cluster needs at least ${MIN_CELLS_PER_SUBCLUSTER}.`);
    out.push({ ...(id ? { id } : { key: `n${++n}` }), title, rationale, cells: kept });
  }
  const loose = (ungrouped || []).filter((cid) => place(cid, 'ungrouped'));
  const missing = scope.cells.filter((c) => !placed.has(c.id)).map((c) => c.id);
  if (missing.length) errors.push(`Every open work cell must be placed exactly once; missing: ${missing.join(', ')}.`);
  const plan = { summary, clusters: out, ungrouped: loose };
  return { ok: errors.length === 0, errors, plan: errors.length ? null : plan };
}

export const ghostId = (key) => `${GHOST_PREFIX}${key}`;
export const isGhost = (id) => typeof id === 'string' && id.startsWith(GHOST_PREFIX);

function destinations(scope, plan) {
  const to = new Map();
  for (const c of plan.clusters) for (const id of c.cells) to.set(id, c.id || ghostId(c.key));
  for (const id of plan.ungrouped) to.set(id, scope.headId);
  return to;
}

// The writes a valid proposal makes, given the beads it was made against.
export function planChanges(beads, scope, plan) {
  const existing = new Map(scope.clusters.map((c) => [c.id, c]));
  const kept = new Set(plan.clusters.filter((c) => c.id).map((c) => c.id));
  const creates = plan.clusters.filter((c) => !c.id).map((c) => ({ key: c.key, title: c.title, rationale: c.rationale }));
  const renames = plan.clusters.filter((c) => c.id && existing.get(c.id).title !== c.title).map((c) => ({ id: c.id, from: existing.get(c.id).title, to: c.title }));
  const reparents = [];
  for (const c of plan.clusters) if (c.id && existing.get(c.id).parentId !== scope.headId) reparents.push({ id: c.id, from: existing.get(c.id).parentId, to: scope.headId, cluster: true });
  const to = destinations(scope, plan);
  for (const cell of scope.cells) if (to.get(cell.id) !== cell.parentId) reparents.push({ id: cell.id, from: cell.parentId, to: to.get(cell.id) });
  const parentAfter = new Map(Object.values(beads).map((b) => [b.id, b.parentId]));
  for (const r of reparents) parentAfter.set(r.id, r.to);
  const kidsAfter = new Map();
  for (const b of Object.values(beads)) {
    const p = parentAfter.get(b.id);
    if (!p) continue;
    if (!kidsAfter.has(p)) kidsAfter.set(p, []);
    kidsAfter.get(p).push(b);
  }
  const removedIds = scope.clusters.filter((c) => !kept.has(c.id)).map((c) => c.id);
  const removing = new Set(removedIds);
  const holdsOpen = (id, seen = new Set()) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return (kidsAfter.get(id) || []).some((b) => (removing.has(b.id) ? holdsOpen(b.id, seen) : b.status !== 'closed' || holdsOpen(b.id, seen)));
  };
  const depth = (id) => scope.clusters.find((c) => c.id === id)?.depth || 0;
  const removed = removedIds.map((id) => ({ id, title: existing.get(id).title }));
  // A removed cluster is closed only once nothing open is left under it;
  // nested ones close before the clusters around them.
  const removes = removed.filter((r) => !holdsOpen(r.id)).sort((a, b) => depth(b.id) - depth(a.id));
  const stranded = removed.filter((r) => holdsOpen(r.id)).map((r) => r.id);
  return { creates, renames, reparents, removes, removed, stranded };
}

// The beads as they would be after applying a proposal, for the map preview.
// New sub-clusters get ghost ids; removed clusters with nothing left under
// them are dropped, and those still holding closed work are drawn closed.
export function previewBeads(beads, scope, plan) {
  const changes = planChanges(beads, scope, plan);
  const out = { ...beads };
  const stamp = new Date(0).toISOString();
  for (const [i, c] of changes.creates.entries()) {
    out[ghostId(c.key)] = {
      id: ghostId(c.key), parentId: scope.headId, title: c.title, kind: 'workstream', issueType: 'epic', status: 'open',
      goal: c.rationale, createdAt: `${stamp}#${String(i).padStart(2, '0')}`, ghost: true, evidence: [], labels: [],
    };
  }
  for (const r of changes.renames) out[r.id] = { ...out[r.id], title: r.to, renamed: r.from };
  for (const r of changes.reparents) out[r.id] = { ...out[r.id], parentId: r.to, moved: true };
  const closing = new Set(changes.removes.map((r) => r.id));
  for (const id of closing) {
    const holds = Object.values(out).some((b) => b.parentId === id);
    if (holds) out[id] = { ...out[id], status: 'closed', removed: true };
    else delete out[id];
  }
  return { beads: out, changes };
}

function destinationName(plan, scope, dest) {
  if (dest === scope.headId) return null;
  const c = plan.clusters.find((x) => (x.id || ghostId(x.key)) === dest);
  return c ? c.title : dest;
}

// A short, human summary of how two proposals differ.
export function compareProposals(scope, a, b) {
  const lines = [];
  const count = (p) => p.clusters.length;
  lines.push(count(a) === count(b)
    ? `Both have ${count(a)} sub-cluster${count(a) === 1 ? '' : 's'}.`
    : `A has ${count(a)} sub-cluster${count(a) === 1 ? '' : 's'}; B has ${count(b)}.`);
  const titles = (p) => new Set(p.clusters.map((c) => c.title.toLowerCase()));
  const ta = titles(a);
  const tb = titles(b);
  const onlyA = a.clusters.filter((c) => !tb.has(c.title.toLowerCase())).map((c) => c.title);
  const onlyB = b.clusters.filter((c) => !ta.has(c.title.toLowerCase())).map((c) => c.title);
  if (onlyA.length) lines.push(`Only A: ${onlyA.join(', ')}.`);
  if (onlyB.length) lines.push(`Only B: ${onlyB.join(', ')}.`);
  const da = destinations(scope, a);
  const db = destinations(scope, b);
  const name = (p, d) => (destinationName(p, scope, d) || 'ungrouped').toLowerCase();
  const differ = scope.cells.filter((c) => name(a, da.get(c.id)) !== name(b, db.get(c.id)));
  lines.push(differ.length
    ? `${differ.length} of ${scope.cells.length} cell${scope.cells.length === 1 ? '' : 's'} land in differently named places.`
    : 'Every cell lands in a place with the same name in both.');
  return lines;
}

// What one proposal does to the cluster as it is now, in words.
export function describeChanges(changes) {
  const out = [];
  const moved = changes.reparents.filter((r) => !r.cluster).length;
  if (changes.creates.length) out.push(`adds ${changes.creates.length}`);
  if (changes.renames.length) out.push(`renames ${changes.renames.length}`);
  if (changes.removed.length) out.push(`removes ${changes.removed.length}`);
  if (moved) out.push(`moves ${moved} cell${moved === 1 ? '' : 's'}`);
  return out.length ? `${out.join(', ')}.` : 'changes nothing.';
}

export function samePlan(a, b) {
  const shape = (p) => JSON.stringify({
    clusters: p.clusters.map((c) => ({ id: c.id || null, title: c.title.toLowerCase(), cells: [...c.cells].sort() })).sort((x, y) => x.title.localeCompare(y.title)),
    ungrouped: [...p.ungrouped].sort(),
  });
  return shape(a) === shape(b);
}

// validatePlan, plus the checks that need the beads themselves.
export function checkPlan(beads, scope, raw) {
  const out = validatePlan(scope, raw);
  if (!out.ok) return out;
  const changes = planChanges(beads, scope, out.plan);
  if (changes.stranded.length) {
    const names = changes.stranded.map((id) => `"${beads[id]?.title || id}"`).join(', ');
    return { ok: false, errors: [`${names} cannot be removed: open work outside this reorganisation is still under ${changes.stranded.length === 1 ? 'it' : 'them'}. Keep ${changes.stranded.length === 1 ? 'it' : 'them'}.`], plan: null };
  }
  return { ...out, changes };
}
