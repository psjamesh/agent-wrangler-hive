import { h } from './dom.js';
import { layoutStyle } from './hub-layout.js';
import { drawnFor } from './drawn-layout.js';

const choices = [
  ['compact', 'Compact', 'Packs each cluster’s cells closely together.'],
  ['hub', 'Hub and spokes', 'Puts a cluster in the centre with its sub-clusters around it. Each sub-cluster’s cells point away from the centre and never touch another group.'],
];

export function layoutStyleForm({ ui, send }, cell) {
  const key = `layout-style:${cell.id}`;
  let draft = ui.form(key);
  if (!draft) {
    draft = { value: layoutStyle(cell.layoutStyle) };
    ui.setForm(key, draft);
  }
  const id = `hive-layout-style-${cell.id}`;
  const current = layoutStyle(cell.layoutStyle);
  return h('form', {
    class: 'hive-form hive-layout-style',
    onsubmit: event => {
      event.preventDefault();
      if (ui.form(key)?.saving) return;
      const value = ui.form(key).value;
      ui.patchForm(key, { saving: true, error: '', saved: false });
      const drawn = drawnFor(ui, cell.id);
      send({ type: 'hive-layout-style', cellId: cell.id, value, ...(drawn ? { positions: drawn.positions, base: drawn.base } : {}) }, {
        onReply: reply => ui.patchForm(key, { saving: false, error: reply.ok ? '' : reply.error || 'Layout could not be saved.', saved: Boolean(reply.ok) }),
      });
    },
  },
  h('fieldset', { class: 'hive-layout-choices', 'aria-describedby': `${id}-help`, disabled: draft.saving },
    h('legend', {}, 'Layout'),
    ...choices.map(([value, label, help]) => h('label', { class: 'hive-layout-choice' },
      h('input', {
        type: 'radio', name: id, value, checked: draft.value === value, 'data-focus-key': `${key}:${value}`,
        onchange: () => ui.patchForm(key, { value, saved: false }),
      }),
      h('span', {}, h('strong', {}, label), h('span', { class: 'hive-muted' }, help))))),
  h('p', { id: `${id}-help`, class: 'hive-muted' }, 'Decides where Hive puts new cells and the cells a Reorganise moves. Cells already on the map stay where they are, including any you placed by hand.'),
  draft.error ? h('p', { class: 'hive-error', role: 'alert' }, draft.error) : null,
  draft.saved ? h('p', { role: 'status' }, 'Layout saved.') : null,
  h('button', { type: 'submit', class: 'hive-btn', disabled: draft.saving || draft.value === current }, draft.saving ? 'Saving…' : 'Save layout'));
}
