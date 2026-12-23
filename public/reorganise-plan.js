export const TITLE_MAX = 120;
export const RATIONALE_MAX = 300;
export const SUMMARY_MAX = 300;
export const SIDE_NAMES = { A: 'Minimal change', B: 'Fresh regroup' };
export const SIDE_TABS = { A: 'Minimal', B: 'Regroup' };

const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const NEW_PREFIX = '~reorg:';
export const newClusterId = (key) => `${NEW_PREFIX}${key}`;
export const isNewCluster = (id) => typeof id === 'string' && id.startsWith(NEW_PREFIX);
export const isCluster = (b) => b?.kind === 'workstream';

function childrenOf(beads) {
  const map = new Map();
  for (const b of Object.values(beads)) {
    if (!b.parentId) continue;
    if (!map.has(b.parentId)) map.set(b.parentId, []);
    map.get(b.parentId).push(b);
  }
  return map;
}

export function reorgScope(beads, headId) {
  const head = beads?.[headId];
  if (!isCluster(head) && head?.kind !== 'goal') return null;
  const kids = childrenOf(beads);
  const clusters = [];
  const cells = [];
  const seen = new Set([headId]);
  const walk = (id) => {
    for (const b of kids.get(id) || []) {
      if (seen.has(b.id) || b.kind === 'goal') continue;
      seen.add(b.id);
      if (b.status !== 'closed') {
        const row = { id: b.id, title: b.title || b.id, parentId: b.parentId };
        if (isCluster(b)) clusters.push(row);
        else cells.push({ ...row, kind: b.kind || 'work', status: b.status });
      }
      walk(b.id);
    }
  };
  walk(headId);
  return { headId, wholeHive: head.kind === 'goal', title: head.title || headId, status: head.status, clusters, cells };
}

export const hasReorganisableWork = (scope) => Boolean(scope && (scope.cells.length || scope.clusters.length));

export function scopeFingerprint(scope) {
  return JSON.stringify([
    scope.headId, scope.title, scope.status,
    [...scope.clusters].sort((a, b) => a.id.localeCompare(b.id)),
    [...scope.cells].sort((a, b) => a.id.localeCompare(b.id)),
  ]);
}

const record = (v) => v && typeof v === 'object' && !Array.isArray(v);
const validLine = (v, max) => typeof v === 'string' && v.trim() && v.length <= max && !CONTROL.test(v);
const fail = (errors) => ({ ok: false, errors, plan: null });

// The model names only changes. Omitted cells and clusters keep their parents.
export function validatePlan(scope, raw) {
  if (!record(raw)) return fail(['The proposal is not an object.']);
  const { summary, clusters = [], moves = [], merges = [] } = raw;
  if (!validLine(summary, SUMMARY_MAX)) return fail(['The proposal needs a short one-line summary.']);
  if (![clusters, moves, merges].every(Array.isArray)) return fail(['clusters, moves and merges must be lists.']);
  if (raw.ungrouped !== undefined || clusters.some((c) => c?.cells !== undefined)) {
    return fail(['This proposal uses the previous organise format. Regenerate it to compare the new layout.']);
  }
  if (Object.keys(raw).some((k) => !['summary', 'clusters', 'moves', 'merges'].includes(k))) return fail(['Use only summary, clusters, moves and merges.']);
  const existing = new Set(scope.clusters.map((c) => c.id));
  const cells = new Set(scope.cells.map((c) => c.id));
  const entries = new Map();
  const errors = [];
  for (const c of clusters) {
    if (!record(c)) { errors.push('Every cluster change must be an object.'); continue; }
    const fresh = c.id === undefined;
    const id = fresh && typeof c.key === 'string' ? newClusterId(c.key) : c.id;
    if ((fresh ? typeof c.key !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(c.key) : !existing.has(id) || c.key !== undefined) || entries.has(id)) {
      errors.push(`Invalid or repeated cluster id or new key: ${JSON.stringify(id)}.`);
      continue;
    }
    if ((fresh || c.title !== undefined) && !validLine(c.title, TITLE_MAX)) errors.push(`Cluster ${id} needs a short one-line title.`);
    if (fresh && !validLine(c.rationale, RATIONALE_MAX)) errors.push(`New cluster ${id} needs a short one-line rationale.`);
    if (fresh && typeof c.parent !== 'string') errors.push(`New cluster ${id} needs a parent.`);
    entries.set(id, fresh
      ? { key: c.key, title: typeof c.title === 'string' ? c.title.trim() : '', rationale: typeof c.rationale === 'string' ? c.rationale.trim() : '', parent: c.parent }
      : { id, ...(typeof c.title === 'string' ? { title: c.title.trim() } : {}), ...(c.parent !== undefined ? { parent: c.parent } : {}) });
  }
  const clusterRef = (id) => id === scope.headId || existing.has(id) || entries.has(id);
  const absorptions = new Map();
  for (const m of merges) {
    if (!record(m) || !existing.has(m.from) || !clusterRef(m.to) || m.from === m.to || absorptions.has(m.from) || entries.has(m.from)) {
      errors.push(`Merge from ${JSON.stringify(m?.from)} needs a distinct existing source and a surviving destination. Do not rename or reparent the source.`);
      continue;
    }
    absorptions.set(m.from, m.to);
  }
  for (const [from, to] of absorptions) {
    if (absorptions.has(to) || (scope.wholeHive && to === scope.headId)) errors.push(`Merge ${from} needs a surviving cluster as its destination.`);
  }
  const safeParent = (id) => clusterRef(id) && !absorptions.has(id);
  for (const [id, c] of entries) {
    if (c.parent !== undefined && !safeParent(c.parent)) errors.push(`Cluster ${id} needs a surviving cluster or the scope head as its parent.`);
  }
  const placed = new Map();
  for (const m of moves) {
    if (!record(m) || !cells.has(m.id) || placed.has(m.id) || !safeParent(m.to) || (scope.wholeHive && m.to === scope.headId)) {
      errors.push(`Move of ${JSON.stringify(m?.id)} needs a distinct active work cell and a surviving cluster as its destination.`);
      continue;
    }
    placed.set(m.id, m.to);
  }
  if (errors.length) return fail(errors);
  return {
    ok: true, errors, plan: {
      summary: summary.trim(), clusters: [...entries.values()],
      moves: [...placed].map(([id, to]) => ({ id, to })),
      merges: [...absorptions].map(([from, to]) => ({ from, to })),
    },
  };
}

export function planChanges(beads, scope, plan) {
  const absorbed = new Map(plan.merges.map(({ from, to }) => [from, to]));
  const entries = new Map(plan.clusters.map((c) => [c.id || newClusterId(c.key), c]));
  const moves = new Map(plan.moves.map(({ id, to }) => [id, to]));
  const creates = [];
  const renames = [];
  const reparents = [];
  const removes = plan.merges.map(({ from, to }) => ({ id: from, title: beads[from]?.title || from, to }));
  for (const [id, c] of entries) {
    if (!c.id) creates.push({ ...c, id });
    else if (c.title !== undefined && c.title !== beads[id]?.title) renames.push({ id, from: beads[id]?.title || id, to: c.title });
  }
  for (const c of scope.clusters) {
    if (absorbed.has(c.id)) continue;
    const to = entries.get(c.id)?.parent ?? absorbed.get(c.parentId) ?? c.parentId;
    if (to !== c.parentId) reparents.push({ id: c.id, from: c.parentId, to, cluster: true });
  }
  for (const c of scope.cells) {
    const to = moves.get(c.id) ?? absorbed.get(c.parentId) ?? c.parentId;
    if (to !== c.parentId) reparents.push({ id: c.id, from: c.parentId, to });
  }
  return { creates, renames, reparents, removes };
}

function parentsAfter(beads, changes) {
  const parents = new Map(Object.values(beads).map((b) => [b.id, b.parentId]));
  for (const c of changes.creates) parents.set(c.id, c.parent);
  for (const r of changes.reparents) parents.set(r.id, r.to);
  return parents;
}

function ancestors(id, parents) {
  const seen = new Set();
  for (let at = parents.get(id); at && !seen.has(at); at = parents.get(at)) seen.add(at);
  return seen;
}

export const MERGE_PICKUP_FIELDS = ['workerProfile', 'briefTemplate', 'auto', 'profileBoundary'];

export function mergePickupSignatures(pickup, encode = (value) => value) {
  const signatures = {};
  for (const field of MERGE_PICKUP_FIELDS) {
    if (!pickup || !Object.hasOwn(pickup, field) || pickup[field] === undefined) continue;
    const canonical = JSON.stringify(pickup[field], (_, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value);
    signatures[field] = encode(canonical);
  }
  return signatures;
}

export function mergePickupConflict(beads, merges) {
  const seen = new Map();
  for (const { id, title, to } of merges) {
    if (!seen.has(to)) seen.set(to, new Map());
    const fields = seen.get(to);
    const signatures = beads[id]?.mergePickup ?? mergePickupSignatures(beads[id]?.pickup);
    for (const [field, value] of Object.entries(signatures)) {
      const previous = fields.get(field);
      if (previous && previous.value !== value) {
        return `"${previous.title}" and "${title}" have conflicting pickup settings (${field}) for the same merge destination (${to}). Give them separate destinations or keep one cluster open.`;
      }
      fields.set(field, { title, value });
    }
  }
  return null;
}

export function checkPlan(beads, scope, raw) {
  const out = validatePlan(scope, raw);
  if (!out.ok) return out;
  const changes = planChanges(beads, scope, out.plan);
  const before = parentsAfter(beads, { creates: [], reparents: [] });
  const after = parentsAfter(beads, changes);
  const ordered = [...changes.creates, ...changes.reparents].map(({ id }) => id);
  for (const id of ordered) {
    if (ancestors(id, after).has(id)) return fail([`Putting ${id} there would create a cycle.`]);
  }
  // New clusters may depend on other new clusters in the same create batch.
  // Send their parents first. Existing clusters move in the restructure batch.
  const depth = (id) => ancestors(id, after).size;
  changes.creates.sort((a, b) => depth(a.id) - depth(b.id));
  const live = [...scope.clusters, ...scope.cells].filter((c) => !changes.removes.some((r) => r.id === c.id));
  for (const r of changes.removes) {
    if (!scope.cells.some((c) => ancestors(c.id, before).has(r.id))) return fail([`"${r.title}" has no active work to move. Keep the cluster open.`]);
    if (live.some((c) => ancestors(c.id, after).has(r.id))) return fail([`"${r.title}" would still contain active work or clusters after the merge.`]);
    if (ancestors(r.to, after).has(r.id)) return fail([`The cluster absorbing "${r.title}" must be outside it after applying.`]);
  }
  const conflict = mergePickupConflict(beads, changes.removes);
  return conflict ? fail([conflict]) : { ...out, changes };
}

export function previewBeads(beads, changes) {
  const out = { ...beads };
  for (const [i, c] of changes.creates.entries()) {
    out[c.id] = {
      id: c.id, parentId: c.parent, title: c.title, kind: 'workstream', issueType: 'epic', status: 'open',
      goal: c.rationale, createdAt: `1970-01-01T00:00:00.000Z#${String(i).padStart(4, '0')}`, evidence: [], labels: [],
    };
  }
  for (const r of changes.renames) out[r.id] = { ...out[r.id], title: r.to };
  for (const r of changes.reparents) out[r.id] = { ...out[r.id], parentId: r.to };
  for (const r of changes.removes) out[r.id] = { ...out[r.id], status: 'closed' };
  return out;
}

export function placedByPreview(beads, changes) {
  const out = new Set(changes.creates.map((c) => c.id));
  const kids = childrenOf(beads);
  const walk = (id) => {
    if (out.has(id)) return;
    out.add(id);
    for (const b of kids.get(id) || []) if (b.status !== 'closed') walk(b.id);
  };
  for (const r of changes.reparents) walk(r.id);
  return out;
}

export function describeChanges(changes) {
  const out = [];
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const nested = changes.reparents.filter((r) => r.cluster).length;
  const moved = changes.reparents.length - nested;
  if (changes.creates.length) out.push(`adds ${count(changes.creates.length, 'cluster')}`);
  if (changes.renames.length) out.push(`renames ${count(changes.renames.length, 'cluster')}`);
  if (changes.removes.length) out.push(`merges ${count(changes.removes.length, 'cluster')}`);
  if (nested) out.push(`moves ${count(nested, 'cluster')}`);
  if (moved) out.push(`moves ${count(moved, 'cell')}`);
  return out.length ? `${out.join(', ')}.` : 'changes nothing.';
}

export function compareProposals(beads, scope, a, b) {
  return [a, b].map((p, i) => `${i === 0 ? 'A' : 'B'} ${describeChanges(planChanges(beads, scope, p))}`);
}

export const STALE_DRIFT = 0.25;

export function baseOf(scope) {
  return {
    headId: scope.headId,
    clusters: scope.clusters.map((c) => ({ id: c.id, title: c.title, parentId: c.parentId })),
    cells: scope.cells.map((c) => ({ id: c.id, parentId: c.parentId })),
  };
}

export function livePlan(beads, base, plan) {
  if (!base || !plan) return fail(['This proposal is no longer available. Regenerate to compare a new layout.']);
  const scope = reorgScope(beads, base.headId);
  if (!scope || scope.status === 'closed') return fail(['This scope is no longer open.']);
  if (!Array.isArray(plan.moves) || !Array.isArray(plan.merges)) {
    return { ...fail(['This proposal uses the previous organise format. Regenerate it to compare the new layout.']), scope, stale: true };
  }
  const old = new Map([...base.cells, ...base.clusters].map((c) => [c.id, c]));
  const now = new Map([...scope.cells, ...scope.clusters].map((c) => [c.id, c]));
  const changed = (id) => old.get(id)?.parentId !== now.get(id)?.parentId || !now.has(id);
  const drift = {
    added: scope.cells.filter((c) => !old.has(c.id)).map((c) => c.id),
    removed: base.cells.filter((c) => !now.has(c.id)).map((c) => c.id),
    moved: scope.cells.filter((c) => old.has(c.id) && changed(c.id)).map((c) => c.id),
    clustersAdded: scope.clusters.filter((c) => !old.has(c.id)).map((c) => c.id),
    clustersGone: base.clusters.filter((c) => !now.has(c.id)).map((c) => c.id),
    renamed: scope.clusters.filter((c) => old.has(c.id) && old.get(c.id).title !== c.title).map((c) => c.id),
    clustersMoved: scope.clusters.filter((c) => old.has(c.id) && changed(c.id)).map((c) => c.id),
  };
  const touched = drift.added.length + drift.removed.length + drift.moved.length;
  const structural = drift.clustersAdded.length + drift.clustersGone.length + drift.renamed.length + drift.clustersMoved.length;
  const state = { scope, drift, changed: touched + structural > 0, stale: structural > 0 || touched >= Math.max(1, base.cells.length) * STALE_DRIFT };
  if (plan.merges.length && state.changed) {
    const parents = (items) => new Map(items.map((c) => [c.id, c.parentId]));
    const original = parents([...base.cells, ...base.clusters]);
    const current = parents([...scope.cells, ...scope.clusters]);
    const involved = new Set(plan.merges.flatMap(({ from, to }) => [from, to]).filter((id) => id !== base.headId && !isNewCluster(id)));
    const edited = Object.values(drift).flat().some((id) => involved.has(id) ||
      [...ancestors(id, original), ...ancestors(id, current)].some((p) => involved.has(p)));
    if (edited) return { ...state, ...fail(['Work in a cluster involved in a merge changed. Regenerate to review the updated merge.']), stale: true };
  }
  const clusters = plan.clusters.filter((c) => !c.id || now.has(c.id)).map((c) => {
    if (!c.id) return c;
    const { title, parent, ...rest } = c;
    return {
      ...rest,
      ...(title !== undefined && old.get(c.id)?.title === now.get(c.id).title ? { title } : {}),
      ...(parent !== undefined && !changed(c.id) ? { parent } : {}),
    };
  });
  const checked = checkPlan(beads, scope, { ...plan, clusters, moves: plan.moves.filter(({ id }) => !changed(id)) });
  return { ...state, ...checked };
}
