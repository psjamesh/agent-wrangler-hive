import { h } from './dom.js';

export function proposedControl({ ui, send }, cell, bead) {
  const proposed = bead.status === 'proposed';
  const editable = cell.enabled && !cell.snapshot && !cell.retired && bead.id !== cell.rootBeadId
    && !['goal', 'workstream', 'external'].includes(bead.kind) && (proposed || (['open', 'deferred'].includes(bead.status) && !bead.ownerSessionId));
  if (!proposed && !editable) return null;
  const key = `proposed:${bead.id}`;
  const draft = ui.form(key) || {};
  const submit = () => {
    if (ui.form(key)?.saving) return;
    ui.patchForm(key, { saving: true, error: '' });
    send({ type: 'hive-bead-proposed', cellId: cell.id, beadId: bead.id, proposed: !proposed, expectedUpdatedAt: bead.updatedAt }, {
      onReply: reply => ui.patchForm(key, { saving: false, error: reply.ok ? '' : reply.error || 'The status could not be saved.' }),
    });
  };
  const since = bead.proposed?.at ? ` on ${bead.proposed.at.slice(0, 10)}` : '';
  return h('section', { class: 'hive-proposed', 'aria-label': proposed ? 'Proposed idea' : 'Proposal status' },
    proposed ? h('p', { role: 'status' }, `Proposed${since}: nobody plans to start it yet. Hive never picks it up, lists it as ready or raises watchdog flags for it.`) : null,
    editable ? h('button', {
      type: 'button', class: 'hive-quiet-btn', disabled: draft.saving, 'data-focus-key': `${key}:toggle`, onclick: submit,
      title: proposed ? 'Make it open work. Hive records the promotion; automatic pickup stays held until the queen marks it ready.' : 'Keep it as an idea nobody plans to start yet. It needs no resume condition and automation ignores it.',
    }, draft.saving ? 'Saving…' : proposed ? 'Promote to open' : 'Mark as proposed') : null,
    editable && draft.error ? h('p', { role: 'alert', class: 'hive-error' }, draft.error) : null);
}
