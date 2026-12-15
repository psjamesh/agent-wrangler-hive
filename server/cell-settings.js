import { exportedGraph } from './admission.js';
import { HiveError, LIMITS, text, beadIdArg, ensureWritable, refuseSnapshot, withLocks, journaled } from './ops.js';
import { HUMAN_ACTOR, normalizeIssue, descendantIds } from './bead-model.js';
import { recordHumanSettingsInput, deliver } from './conversation.js';

function editableCell(rt, cellId) {
  ensureWritable(rt);
  const cell = rt.metadata.cell(cellId);
  if (!cell) throw new HiveError('Unknown hive.');
  refuseSnapshot(cell);
  if (cell.retired) throw new HiveError('This hive is retired. Reopen it to edit it.');
  return cell;
}

export async function renameCell(rt, host, { cellId, name }) {
  const cell = editableCell(rt, cellId);
  const clean = text(name, 'name', LIMITS.title, { required: true });
  const task = host.tasks.get(cell.taskId);
  if (!task) throw new HiveError('The task for this hive no longer exists.');
  if (task.name === clean) return { name: clean };
  if (typeof host.tasks.rename !== 'function') throw new HiveError('This Agent Wrangler host cannot rename tasks.');
  if (!await host.tasks.rename(cell.taskId, clean)) throw new HiveError('The task could not be renamed.');
  Promise.resolve(host.rebuild?.()).catch(err => rt.log(`hive: rebuild after rename failed: ${err.message}`));
  return { name: clean };
}

export async function saveCellGoal(rt, host, { cellId, goal, acceptance, expectedUpdatedAt }) {
  const cell = editableCell(rt, cellId);
  if (!cell.rootBeadId) throw new HiveError('This hive has no description cell yet.');
  if (typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt) throw new HiveError('The description revision is missing. Reopen settings and try again.', 'stale');
  const patch = {};
  for (const [key, value] of Object.entries({ goal, acceptance })) {
    if (typeof value !== 'string') throw new HiveError(`${key} must be a string.`);
    patch[key] = text(value, key, LIMITS.long);
  }
  return withLocks([`bead:${cell.rootBeadId}`], () => journaled(rt, {
    kind: 'update-bead', cellId, actor: HUMAN_ACTOR, summary: 'Human edited hive description and done when',
    beadIds: [cell.rootBeadId], intent: { beadId: cell.rootBeadId, fields: ['goal', 'acceptance'] },
  }, async (opId, phase) => {
    const written = await rt.beads.update(cell.rootBeadId, patch, HUMAN_ACTOR, context => {
      const current = exportedGraph(context).beads[cell.rootBeadId];
      editableCell(rt, cellId);
      if (!current || current.updatedAt !== expectedUpdatedAt) throw new HiveError('The description changed. Reopen settings and try again.', 'stale');
    });
    phase.applied = true;
    const saved = await recordHumanSettingsInput(rt, {
      cellId, beadId: cell.rootBeadId, newThread: { title: 'Hive description edited', beadId: cell.rootBeadId },
      text: `I edited this hive’s Description and Done when in settings. Read the updated goal and acceptance on ${cell.rootBeadId} and use them for this hive’s work.`,
    });
    const delivery = await deliver(rt, host, { cellId, messageId: saved.id }).catch(err => ({ state: 'failed', error: err.message }));
    let updatedAt = written?.updated_at;
    if (!updatedAt) {
      const fresh = await rt.beads.show(cell.rootBeadId);
      const current = fresh && normalizeIssue(fresh);
      if (!current || current.goal !== patch.goal || current.acceptance !== patch.acceptance) throw new HiveError('The description changed again after saving. Reopen settings before editing again.', 'partial');
      updatedAt = fresh.updated_at;
    }
    if (!updatedAt) throw new HiveError('The description was saved but its revision could not be read. Reopen settings before editing again.', 'partial');
    return { messageId: saved.id, delivery, updatedAt };
  }));
}

function renameableBead(rt, cell, beads, id) {
  const bead = beads[id];
  if (!bead || id === cell.rootBeadId || !descendantIds(beads, cell.rootBeadId).has(id)) throw new HiveError(`${id} is not a cell in this hive.`, 'stale');
  if (bead.status === 'closed') throw new HiveError(`${id} is closed. Reopen it before renaming it.`, 'refused');
  return bead;
}

export async function renameBead(rt, { cellId, beadId, title }) {
  const cell = editableCell(rt, cellId);
  if (!cell.enabled) throw new HiveError('This hive is off. Turn it on to rename its cells.');
  if (!cell.rootBeadId) throw new HiveError('This hive has no description cell yet.');
  const id = beadIdArg(beadId, 'beadId');
  const clean = text(title, 'title', LIMITS.title, { required: true });
  const bead = renameableBead(rt, cell, rt.snapshots.graph.beads, id);
  if (bead.title === clean) return { beadId: id, title: clean };
  await withLocks([`bead:${id}`], () => journaled(rt, {
    kind: 'update-bead', cellId: cell.id, actor: HUMAN_ACTOR, summary: `Human renamed ${id}`,
    beadIds: [id], intent: { beadId: id, fields: ['title'] },
  }, async (opId, phase) => {
    await rt.beads.update(id, { title: clean }, HUMAN_ACTOR, context => {
      const current = editableCell(rt, cellId);
      if (!current.enabled) throw new HiveError('This hive is off. Turn it on to rename its cells.');
      renameableBead(rt, current, exportedGraph(context).beads, id);
    });
    phase.applied = true;
  }));
  await rt.snapshots.refresh?.();
  return { beadId: id, title: clean };
}
