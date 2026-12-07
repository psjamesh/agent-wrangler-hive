import { h } from './dom.js';

const choices = [['warn', 'Warn'], ['require', 'Require']];

export function threadDestinationsForm({ ui, send }, cell) {
  const key = `thread-destinations:${cell.id}`;
  let draft = ui.form(key);
  if (!draft) {
    draft = { value: cell.threadDestinations === 'require' ? 'require' : 'warn' };
    ui.setForm(key, draft);
  }
  const id = `hive-thread-destinations-${cell.id}`;
  return h('form', {
    class: 'hive-form',
    onsubmit: event => {
      event.preventDefault();
      if (ui.form(key)?.saving) return;
      const value = ui.form(key).value;
      ui.patchForm(key, { saving: true, error: '', saved: false });
      send({ type: 'hive-thread-destinations', cellId: cell.id, value }, {
        onReply: reply => ui.patchForm(key, { saving: false, error: reply.ok ? '' : reply.error || 'Topic destinations could not be saved.', saved: Boolean(reply.ok) }),
      });
    },
  },
  h('label', { for: id }, 'Topic destinations'),
  h('select', {
    id, disabled: draft.saving, 'data-focus-key': key, 'aria-describedby': `${id}-help`,
    onchange: event => ui.patchForm(key, { value: event.target.value, saved: false }),
  }, ...choices.map(([value, label]) => h('option', { value, selected: draft.value === value }, label))),
  h('p', { id: `${id}-help`, class: 'hive-muted' }, 'Agents must say where each post and request goes: a reply, an existing topic or a new topic. Warn still saves a post without one and lists the likely topics. Require refuses it until the agent picks one.'),
  draft.error ? h('p', { class: 'hive-error', role: 'alert' }, draft.error) : null,
  draft.saved ? h('p', { role: 'status' }, 'Topic destinations saved.') : null,
  h('button', { type: 'submit', class: 'hive-btn', disabled: draft.saving }, draft.saving ? 'Saving…' : 'Save topic destinations'));
}
