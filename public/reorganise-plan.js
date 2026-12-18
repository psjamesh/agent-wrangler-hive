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
export const SIDE_NAMES = { A: 'Minimal change', B: 'Fresh regroup' };
export const SIDE_TABS = { A: 'Minimal', B: 'Regroup' };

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
export function validatePlan(scope, raw, { rebased = false } = {}) {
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
  if (!rebased && clusters.length === 1) errors.push('A split needs at least two sub-clusters. Use none to keep every cell directly in the cluster.');
  if (!rebased && clusters.length && !splitAllowed(scope)) errors.push(`This cluster has ${scope.cells.length} open work cell(s); it is split only from ${MIN_CELLS_TO_SPLIT}, so the proposal must have no sub-clusters.`);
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
    if (!rebased && cells && cells.length < MIN_CELLS_PER_SUBCLUSTER) errors.push(`"${title || where}" holds ${cells.length} cell(s); every sub-cluster needs at least ${MIN_CELLS_PER_SUBCLUSTER}.`);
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

// The cells and clusters whose saved hex the preview drops so they are laid
// out afresh in the hive's layout style: all the open work under the
// reorganised cluster, including the clusters it creates. The cluster itself
// and its closed work keep their hexes. A proposal that changes nothing
// re-lays nothing.
export function placedByPreview(beads, changes, headId) {
  const out = new Set();
  if (!changes.creates.length && !changes.renames.length && !changes.reparents.length && !changes.removes.length) return out;
  const kids = childrenOf(beads);
  const walk = (id) => {
    for (const b of kids.get(id) || []) {
      if (b.status === 'closed' || out.has(b.id)) continue;
      out.add(b.id);
      walk(b.id);
    }
  };
  walk(headId);
  return out;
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
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const moved = changes.reparents.filter((r) => !r.cluster).length;
  if (changes.creates.length) out.push(`adds ${count(changes.creates.length, 'sub-cluster')}`);
  if (changes.renames.length) out.push(`renames ${changes.renames.length}`);
  if (changes.removed.length) out.push(`removes ${changes.removed.length}`);
  if (moved) out.push(`moves ${count(moved, 'cell')}`);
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
export function checkPlan(beads, scope, raw, options = {}) {
  const out = validatePlan(scope, raw, options);
  if (!out.ok) return out;
  const changes = planChanges(beads, scope, out.plan);
  if (changes.stranded.length) {
    const names = changes.stranded.map((id) => `"${beads[id]?.title || id}"`).join(', ');
    return { ok: false, errors: [`${names} cannot be removed: open work outside this reorganisation is still under ${changes.stranded.length === 1 ? 'it' : 'them'}. Keep ${changes.stranded.length === 1 ? 'it' : 'them'}.`], plan: null };
  }
  return { ...out, changes };
}

// A proposal is a delta against the cluster as it was when the proposal was
// made: its base. The map stays editable while proposals are compared, so
// every view and the final apply rebase the delta on the live work:
// - cells added since the base go to an "Unsorted" sub-cluster (or stay
//   ungrouped when the proposal has no sub-clusters or no room for one more);
// - cells closed, deleted or moved out of the cluster are dropped;
// - a cell the human moved stays where they put it;
// - a sub-cluster the human renamed keeps their name, and stays with its own
//   cells even if the proposal removed it; one they removed is
//   not brought back and its planned cells go to "Unsorted", and one they
//   added is kept as it is.
export const STALE_DRIFT = 0.25;
export const UNSORTED = 'Unsorted';
const KEPT_RATIONALE = 'Kept as it was arranged while comparing.';

export function baseOf(scope) {
  return {
    headId: scope.headId,
    clusters: scope.clusters.map((c) => ({ id: c.id, title: c.title, parentId: c.parentId })),
    cells: scope.cells.map((c) => ({ id: c.id, parentId: c.parentId })),
  };
}

export function rebasePlan(base, plan, beads) {
  const live = reorgScope(beads, base.headId);
  if (!live || live.status === 'closed') return null;
  const baseCells = new Map(base.cells.map((c) => [c.id, c]));
  const baseClusters = new Map(base.clusters.map((c) => [c.id, c]));
  const liveCells = new Map(live.cells.map((c) => [c.id, c]));
  const liveClusters = new Map(live.clusters.map((c) => [c.id, c]));
  const added = live.cells.filter((c) => !baseCells.has(c.id)).map((c) => c.id);
  const removed = base.cells.filter((c) => !liveCells.has(c.id)).map((c) => c.id);
  const moved = new Set(live.cells.filter((c) => baseCells.has(c.id) && baseCells.get(c.id).parentId !== c.parentId).map((c) => c.id));
  const clustersAdded = live.clusters.filter((c) => !baseClusters.has(c.id)).map((c) => c.id);
  const clustersGone = base.clusters.filter((c) => !liveClusters.has(c.id)).map((c) => c.id);
  const renamed = new Set(live.clusters.filter((c) => baseClusters.has(c.id) && baseClusters.get(c.id).title !== c.title).map((c) => c.id));
  const clustersMoved = live.clusters.filter((c) => baseClusters.has(c.id) && baseClusters.get(c.id).parentId !== c.parentId).map((c) => c.id);
  const stays = (id) => liveCells.has(id) && !moved.has(id);
  const orphans = [];
  const clusters = [];
  for (const c of plan.clusters) {
    if (c.id && !liveClusters.has(c.id)) {
      orphans.push(...c.cells.filter(stays));
      continue;
    }
    const cells = c.cells.filter(stays);
    if (!c.id && !cells.length) continue;
    clusters.push({ ...c, title: c.id && renamed.has(c.id) ? liveClusters.get(c.id).title : c.title, cells });
  }
  const ungrouped = plan.ungrouped.filter(stays);
  const entry = (id) => {
    let c = clusters.find((x) => x.id === id);
    if (!c) {
      c = { id, title: liveClusters.get(id).title, rationale: KEPT_RATIONALE, cells: [] };
      clusters.push(c);
    }
    return c;
  };
  for (const id of renamed) {
    if (clusters.some((c) => c.id === id)) continue;
    const own = live.cells.filter((c) => c.parentId === id && baseCells.has(c.id) && stays(c.id)).map((c) => c.id);
    const mine = new Set(own);
    for (const c of clusters) c.cells = c.cells.filter((x) => !mine.has(x));
    for (let i = ungrouped.length - 1; i >= 0; i -= 1) if (mine.has(ungrouped[i])) ungrouped.splice(i, 1);
    for (let i = orphans.length - 1; i >= 0; i -= 1) if (mine.has(orphans[i])) orphans.splice(i, 1);
    entry(id).cells.push(...own);
  }
  for (const id of moved) {
    const dest = liveCells.get(id).parentId;
    if (dest === base.headId) ungrouped.push(id);
    else entry(dest).cells.push(id);
  }
  for (const id of clustersAdded) entry(id);
  orphans.push(...added);
  if (orphans.length) {
    const taken = new Set(clusters.map((c) => c.title.toLowerCase()));
    if (clusters.length && clusters.length < MAX_SUBCLUSTERS) {
      let title = UNSORTED;
      for (let i = 2; taken.has(title.toLowerCase()); i += 1) title = `${UNSORTED} ${i}`;
      clusters.push({ key: 'unsorted', title, rationale: 'Work added, or left without a place, while comparing.', cells: orphans });
    } else ungrouped.push(...orphans);
  }
  const touched = added.length + removed.length + moved.size;
  const structural = clustersAdded.length + clustersGone.length + renamed.size + clustersMoved.length;
  const drift = { added, removed, moved: [...moved], clustersAdded, clustersGone, renamed: [...renamed], clustersMoved };
  return {
    scope: live,
    plan: { summary: plan.summary, clusters, ungrouped },
    drift,
    changed: touched + structural > 0,
    stale: structural > 0 || touched >= Math.max(1, base.cells.length) * STALE_DRIFT,
  };
}

// The rebased proposal, checked against the live work, with its writes.
export function livePlan(beads, base, plan) {
  const rebased = rebasePlan(base, plan, beads);
  if (!rebased) return { ok: false, errors: ['The cluster is no longer open.'] };
  const checked = checkPlan(beads, rebased.scope, rebased.plan, { rebased: true });
  return { ...rebased, ...checked, plan: checked.plan || rebased.plan };
}
