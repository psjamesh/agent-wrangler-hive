import { h } from './dom.js';
import { cellName } from './model.js';

export function cellTitle({ graph, ui, send }, cell, prefix = 'rename') {
  const name = cellName(graph, cell);
  const key = `${prefix}:${cell.id}`;
  const focusKey = `${prefix}-open:${cell.id}`;
  const focus = target => requestAnimationFrame(() => document.querySelector(`[data-focus-key="${target}"]`)?.focus());
  const draft = ui.form(key);
  if (cell.snapshot || cell.retired) return h('span', {}, name);
  if (!draft) return h('button', {
    type: 'button', class: 'hive-title-btn', title: 'Rename hive', 'aria-label': `Rename hive: ${name}`, 'data-focus-key': focusKey,
    onclick: () => { ui.setForm(key, { name }); focus(key); },
  }, name);
  const cancel = () => { if (!ui.form(key)?.saving) { ui.setForm(key, null); focus(focusKey); } };
  return h('form', {
    class: 'hive-title-edit', onsubmit: e => {
      e.preventDefault();
      const current = ui.form(key);
      if (current.saving) return;
      ui.patchForm(key, { saving: true, error: '' });
      send({ type: 'hive-cell-rename', cellId: cell.id, name: current.name }, { onReply: reply => {
        if (reply.ok) { ui.setForm(key, null); focus(focusKey); }
        else { ui.patchForm(key, { saving: false, error: reply.error || 'Could not rename hive.' }); focus(key); }
      } });
    },
    onkeydown: e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); } },
  }, h('input', {
    type: 'text', value: draft.name, required: true, maxlength: 200, disabled: draft.saving,
    'aria-label': 'Hive name', 'data-focus-key': key,
    oninput: e => ui.patchForm(key, { name: e.target.value }),
  }), h('button', { type: 'submit', class: 'hive-quiet-btn', disabled: draft.saving }, draft.saving ? 'Saving…' : 'Save'),
  h('button', { type: 'button', class: 'hive-quiet-btn', disabled: draft.saving, onclick: cancel }, 'Cancel'),
  draft.error ? h('span', { role: 'alert', class: 'hive-error' }, draft.error) : null);
}

export function cellGoalForm({ hive, ui, send }, cell) {
  const root = hive.beads[cell.rootBeadId];
  const key = `goal:${cell.id}`;
  let draft = ui.form(key);
  if (!draft) {
    draft = { goal: root?.goal || '', acceptance: root?.acceptance || '', expectedUpdatedAt: root?.updatedAt };
    if (root?.updatedAt) ui.patchForm(key, draft);
  }
  const readOnly = Boolean(cell.snapshot || cell.retired || !root || !draft.expectedUpdatedAt);
  return h('form', {
    class: 'hive-form hive-goal', onsubmit: event => {
      event.preventDefault();
      if (readOnly || ui.form(key)?.saving) return;
      const current = ui.form(key);
      ui.patchForm(key, { saving: true, error: '', saved: false });
      send({ type: 'hive-cell-goal', cellId: cell.id, goal: current.goal, acceptance: current.acceptance, expectedUpdatedAt: current.expectedUpdatedAt }, {
        onReply: reply => ui.patchForm(key, { saving: false, error: reply.ok ? '' : reply.error || 'Could not save the description.', saved: Boolean(reply.ok), ...(reply.ok ? { expectedUpdatedAt: reply.updatedAt } : {}) }),
      });
    },
  }, ...[['goal', 'Description', 'What this hive is for. The queen works from this.'], ['acceptance', 'Done when']].map(([field, label, hint]) => h('label', { class: 'hive-field', for: `${key}:${field}` }, label,
    h('textarea', { id: `${key}:${field}`, rows: 4, maxlength: 20000, value: draft[field], disabled: readOnly || draft.saving,
      'data-focus-key': `${key}:${field}`, oninput: e => ui.patchForm(key, { [field]: e.target.value, saved: false }),
    }), hint ? h('small', { class: 'hive-muted' }, hint) : null)),
  h('p', { class: 'hive-muted' }, 'Markdown supported. Edits are recorded as human input for the queen.'),
  draft.error ? h('p', { role: 'alert', class: 'hive-error' }, draft.error) : null,
  draft.saved ? h('p', { role: 'status' }, 'Description and done when saved.') : null,
  readOnly ? null : h('button', { type: 'submit', class: 'hive-btn', disabled: draft.saving }, draft.saving ? 'Saving…' : 'Save description and done when'));
}

export const BEAD_RENAME = 'beadRename';
let renameToken = 0;

export function canRenameBead(cell, bead) {
  return Boolean(cell?.enabled && !cell.snapshot && !cell.retired && bead && bead.id !== cell.rootBeadId && bead.status !== 'closed');
}

export function startBeadRename({ ui }, cell, bead) {
  ui.setForm(BEAD_RENAME, { cellId: cell.id, beadId: bead.id, title: bead.title || '', token: ++renameToken });
  requestAnimationFrame(() => document.querySelector(`[data-focus-key="bead-rename:${bead.id}"]`)?.focus());
}

export function beadTitle(ctx, cell, bead) {
  const { ui, send } = ctx;
  const title = bead.title || bead.id;
  const focusKey = `bead-rename-open:${bead.id}`;
  const focus = target => requestAnimationFrame(() => document.querySelector(`[data-focus-key="${target}"]`)?.focus());
  if (!canRenameBead(cell, bead)) return h('h3', {}, title);
  const draft = ui.form(BEAD_RENAME);
  if (draft?.cellId !== cell.id || draft.beadId !== bead.id) return h('h3', {}, h('button', {
    type: 'button', class: 'hive-title-btn', title: `Rename: ${title}`, 'aria-label': `Rename ${bead.kind === 'workstream' ? 'cluster' : 'cell'}: ${title}`, 'data-focus-key': focusKey,
    onclick: () => startBeadRename(ctx, cell, bead),
  }, title));
  const cancel = () => { if (!ui.form(BEAD_RENAME)?.saving) { ui.setForm(BEAD_RENAME, null); focus(focusKey); } };
  return h('form', {
    class: 'hive-title-edit', onsubmit: e => {
      e.preventDefault();
      const current = ui.form(BEAD_RENAME);
      const value = (current?.title || '').trim();
      if (!current || current.saving || !value) return;
      const { token } = current;
      ui.patchForm(BEAD_RENAME, { saving: true, error: '' });
      send({ type: 'hive-bead-rename', cellId: cell.id, beadId: bead.id, title: value }, { onReply: reply => {
        const mine = ui.form(BEAD_RENAME)?.token === token;
        if (reply.ok) { if (mine) { ui.setForm(BEAD_RENAME, null); focus(focusKey); } }
        else if (mine) { ui.patchForm(BEAD_RENAME, { saving: false, error: reply.error || 'Could not rename it.' }); focus(`bead-rename:${bead.id}`); }
        else ctx.notice?.(`Could not rename ${title}: ${reply.error || 'the rename failed.'}`, { severity: 'error' });
      } });
    },
    onkeydown: e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); } },
  }, h('input', {
    type: 'text', value: draft.title, required: true, maxlength: 200, disabled: draft.saving,
    'aria-label': bead.kind === 'workstream' ? 'Cluster title' : 'Cell title', 'data-focus-key': `bead-rename:${bead.id}`,
    oninput: e => ui.patchForm(BEAD_RENAME, { title: e.target.value }),
  }), h('button', { type: 'submit', class: 'hive-quiet-btn', disabled: draft.saving }, draft.saving ? 'Saving…' : 'Save'),
  h('button', { type: 'button', class: 'hive-quiet-btn', disabled: draft.saving, onclick: cancel }, 'Cancel'),
  draft.error ? h('span', { role: 'alert', class: 'hive-error' }, draft.error) : null);
}
