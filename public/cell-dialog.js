import { h } from './dom.js';
import { handoverFields, handoverError } from './handover-fields.js';
import { launchDraft, launchFields, launchSummary, instructionsField, queenLaunch } from './widgets.js';
import { disposeExtLaunch, extLaunchFields, readExtLaunch, validateExtLaunch } from './ext-launch-fields.js';

const FORM = 'cell-dialog';
const DESCRIPTION_HINT = 'What this hive is for. The queen works from this.';
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

let seq = 0;
const nextId = () => `d${Date.now().toString(36)}${(seq += 1)}`;

// `opener` is the focus key of the button that opened the dialog, kept apart
// from the mode so focus returns there whichever mode the dialog ends in.
export function openCellDialog(ui, mode, opener) {
  const cur = ui.form(FORM);
  ui.setForm(FORM, cur ? { ...cur, opener: cur.pending ? cur.opener : opener } : { id: nextId(), mode, opener, error: null, autoCompactTokens: 250000 });
}

function closeDialog(ui) {
  const opener = ui.form(FORM)?.opener;
  ui.setForm(FORM, null);
  disposeExtLaunch(FORM);
  if (opener) requestAnimationFrame(() => document.querySelector(`[data-focus-key="${CSS.escape(opener)}"]`)?.focus());
}

function firstLine(text) {
  const line = String(text || '').split('\n').find((l) => l.trim())?.trim() || '';
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
}

function disclosure({ id, label, open, summary, onToggle, body }) {
  return h('div', { class: `hive-disclosure${open ? ' is-open' : ''}` },
    h('button', { type: 'button', class: 'hive-disclosure-btn', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': id, onclick: onToggle, 'data-focus-key': `${id}-toggle` },
      h('span', { class: 'hive-disclosure-mark', 'aria-hidden': 'true' }),
      h('span', { class: 'hive-disclosure-label' }, label),
      !open && summary ? h('span', { class: 'hive-disclosure-summary' }, summary) : null),
    open ? h('div', { class: 'hive-disclosure-body', id }, body) : null);
}

// New cell or existing task, in one dialog. Only what a cell needs is shown
// first; how the queen works and the launch details are opened on request.
export function cellDialog(ctx) {
  const { ui, send, busy, graph, hive, api } = ctx;
  const v = ui.form(FORM);
  if (!v) return null;
  const mode = v.mode === 'adopt' ? 'adopt' : 'new';
  const patch = (p) => ui.patchForm(FORM, p);
  const set = (p) => ui.setForm(FORM, { ...ui.form(FORM), ...p });
  const used = new Set(Object.values(hive.cells).map((c) => c.taskId));
  const tasks = (graph?.tasks?.tasks || []).filter((t) => !t.archivedAt && !t.archived && !used.has(t.id) && t.id !== 'adhoc');
  // The task is only ever the one the human picked. If it leaves the list
  // (archived, already a cell), the choice is cleared rather than moved to
  // another task.
  const taskGone = Boolean(v.taskId) && !tasks.some((t) => t.id === v.taskId);
  const taskId = taskGone ? '' : v.taskId || '';
  const launching = mode === 'new' || Boolean(taskId);
  const kind = mode === 'new' ? 'hive-cell-create' : 'hive-cell-adopt';
  // A create or adopt still in flight blocks another, even from a dialog
  // reopened after Cancel: the old request may yet create its task.
  const inFlight = () => busy('hive-cell-create') || busy('hive-cell-adopt');
  const working = Boolean(v.pending) || inFlight();
  const titleId = 'hive-dialog-title';
  const what = mode === 'new' ? 'New hive' : 'Add existing task';

  const fail = (text) => set({ error: text });
  // A reply belongs to the request that sent it. If the dialog was closed,
  // reopened or resubmitted since, the outcome becomes a notice and never
  // reopens, clears or redirects the newer dialog.
  const current = (reqId) => ui.form(FORM)?.pending === reqId;
  const submit = () => {
    const cur = ui.form(FORM) || {};
    if (cur.pending || inFlight()) return;
    const typed = cur.instructions?.trim() || '';
    const instructions = mode === 'new' ? typed : (typed || undefined);
    const sourceError = handoverError(hive, cur, mode === 'new' ? null : taskId);
    if (sourceError) return fail(sourceError);
    const extError = validateExtLaunch(FORM);
    if (extError) return fail(extError);
    const queen = { handoverSourceSessionId: cur.handoverSourceSessionId || '', archiveSourceAfterHandover: cur.archiveSourceAfterHandover !== false, agent: cur.agent || launchDraft(api, cur).agent, model: queenLaunch(api, cur, hive.queenRatings).model || undefined, effort: queenLaunch(api, cur, hive.queenRatings).effort || undefined, autoCompactTokens: cur.autoCompactTokens, cwd: cur.cwd, ext: readExtLaunch(FORM) };
    let msg;
    if (mode === 'new') {
      if (!cur.name?.trim()) return fail('Give the hive a name.');
      msg = { type: kind, name: cur.name, goal: cur.goal || '', acceptance: cur.acceptance || '', instructions, queen };
    } else {
      if (!taskId) return fail('Choose a task.');
      msg = {
        type: kind,
        taskId,
        goal: cur.goal || '',
        acceptance: cur.acceptance || '',
        instructions,
        queen,
      };
    }
    const reqId = nextId();
    set({ error: null, pending: reqId });
    send(msg, {
      onReply: (frame) => {
        const mine = current(reqId);
        if (!frame.ok) {
          const error = frame.error || (mode === 'new' ? 'Could not create the hive.' : 'Could not add the task.');
          if (mine) set({ error, pending: null });
          else ctx.notice(`${what} (closed earlier): ${error}`, { severity: 'error' });
          return;
        }
        if (!mine) {
          ctx.notice(`${what} (closed earlier) finished: the hive was added. Open it from All hives.`, { severity: 'info' });
          if (frame.rootError) ctx.notice(`Its description was not created: ${frame.rootError}`, { severity: 'error' });
          if (frame.launchError) ctx.notice(`Its queen did not launch: ${frame.launchError}. Launch it again from the hive; the task is kept.`, { severity: 'error' });
          return;
        }
        ui.setForm(FORM, null);
        disposeExtLaunch(FORM);
        if (frame.rootError) ctx.notice(`The hive was added, but its description was not created: ${frame.rootError}`, { severity: 'error' });
        if (frame.launchError) ctx.notice(`The hive was added, but its queen did not launch: ${frame.launchError}. Launch it again from the hive; the task is kept.`, { severity: 'error' });
        if (mode === 'new') ui.openCell(frame.cellId);
        else {
          if (!frame.reenabled) ctx.notice('The task is now a hive, shown in All hives. Once its queen is active, it maps the existing work into cells and links its sessions.', { severity: 'info' });
          ui.highlightCell(frame.cellId);
        }
      },
    });
  };

  const field = (label, control, hint) => h('label', { class: 'hive-field' }, h('span', {}, label), control, hint ? h('small', { class: 'hive-muted' }, hint) : null);
  const queenId = 'hive-dialog-queen';
  const toggleQueen = () => {
    const open = !ui.form(FORM)?.queenOpen;
    set({ queenOpen: open });
    if (open) requestAnimationFrame(() => document.getElementById(queenId)?.querySelector(FOCUSABLE)?.focus());
  };
  const queenRow = launching
    ? h('div', { class: 'hive-queen-summary' },
      h('span', { class: 'hive-fact-label' }, 'Queen'),
      h('span', {}, `Launches a new session: ${launchSummary(api, v, hive.queenRatings)}`),
      h('button', { type: 'button', class: 'hive-link-btn', 'aria-expanded': v.queenOpen ? 'true' : 'false', 'aria-controls': queenId, onclick: toggleQueen, 'data-focus-key': 'dialog-queen-change' }, v.queenOpen ? 'Hide' : 'Change'))
    : null;
  const queenSettings = launching && v.queenOpen
    ? h('div', { class: 'hive-dialog-grid', id: queenId, role: 'group', 'aria-label': 'Queen launch settings' }, launchFields(api, v, (next) => set(next), (p) => patch(p), hive.queenRatings))
    : null;
  const extFields = launching ? extLaunchFields(api, FORM, { draft: launchDraft(api, v, hive.queenRatings), graph: ctx.boardGraph }) : null;

  const how = disclosure({
    id: 'hive-dialog-how',
    label: 'How the queen works',
    open: Boolean(v.how),
    summary: v.instructions?.trim() ? firstLine(v.instructions) : 'Optional instructions',
    onToggle: () => set({ how: !v.how }),
    body: instructionsField(v.instructions, (text) => patch({ instructions: text }), 'dialog-instructions'),
  });

  const moreBody = [
    mode === 'adopt' ? field('Description', h('textarea', { rows: '2', value: v.goal || '', oninput: (e) => patch({ goal: e.target.value }), 'data-focus-key': 'dialog-goal' }), DESCRIPTION_HINT) : null,
    field('Done when', h('textarea', { rows: '2', value: v.acceptance || '', oninput: (e) => patch({ acceptance: e.target.value }), 'data-focus-key': 'dialog-acceptance' })),
  ];
  const more = disclosure({
    id: 'hive-dialog-more',
    label: 'More options',
    open: Boolean(v.more),
    summary: mode === 'adopt' ? 'Description, done when' : 'Done when',
    onToggle: () => set({ more: !v.more }),
    body: moreBody,
  });

  const body = mode === 'new'
    ? [
      field('Name', h('input', { type: 'text', required: true, maxlength: '200', value: v.name || '', oninput: (e) => patch({ name: e.target.value }), 'data-focus-key': 'dialog-name', 'data-autofocus': '' })),
      field('Description', h('textarea', { rows: '2', value: v.goal || '', placeholder: 'Optional', oninput: (e) => patch({ goal: e.target.value }), 'data-focus-key': 'dialog-goal' }), DESCRIPTION_HINT),
      queenRow,
      queenSettings,
      extFields,
      handoverFields(hive, v, set),
      how,
      more,
    ]
    : [
      tasks.length
        ? field('Task', h('select', { onchange: (e) => set({ taskId: e.target.value, handoverSourceSessionId: '', archiveSourceAfterHandover: true }), 'data-focus-key': 'dialog-task', 'data-autofocus': '' },
          h('option', { value: '', selected: !taskId }, 'Choose a task…'),
          tasks.map((t) => h('option', { value: t.id, selected: t.id === taskId }, t.name))),
        taskGone ? 'The task you chose is no longer available. Choose a task and its queen again.' : null)
        : h('p', { class: 'hive-muted', 'data-autofocus': '', tabindex: '-1' }, 'Every task on the board is already a hive.'),
      queenRow,
      queenSettings,
      extFields,
      taskId ? handoverFields(hive, v, set, taskId) : null,
      tasks.length ? how : null,
      tasks.length ? more : null,
    ];

  const dialog = h('form', {
    class: 'hive-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': titleId,
    onsubmit: (e) => { e.preventDefault(); if (!working) submit(); },
    onkeydown: (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeDialog(ui); return; }
      if (e.key !== 'Tab') return;
      const items = [...e.currentTarget.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    },
  },
  h('header', { class: 'hive-dialog-head' },
    h('h2', { id: titleId }, mode === 'new' ? 'New hive' : 'Add an existing task'),
    h('div', { class: 'hive-segmented', role: 'group', 'aria-label': 'Kind of hive' },
      h('button', { type: 'button', 'aria-pressed': mode === 'new' ? 'true' : 'false', disabled: working, onclick: () => set({ mode: 'new', error: null }), 'data-focus-key': 'dialog-mode-new' }, 'New hive'),
      h('button', { type: 'button', 'aria-pressed': mode === 'adopt' ? 'true' : 'false', disabled: working, onclick: () => set({ mode: 'adopt', error: null }), 'data-focus-key': 'dialog-mode-adopt' }, 'Existing task'))),
  h('div', { class: 'hive-dialog-body', dataset: { scrollKey: 'cell-dialog' } },
    h('p', { class: 'hive-muted hive-dialog-lead' }, mode === 'new'
      ? 'Creates a task on the board and launches its queen. If the launch fails, the task is kept and you launch again from the hive.'
      : 'Turns a task already on the board into a hive, and launches a new queen. Once active, the queen maps the task\'s existing work into cells and links its sessions; existing sessions are not turned into cells automatically.'),
    body),
  !v.pending && inFlight() ? h('p', { class: 'hive-dialog-note', role: 'status' }, 'An earlier request is still running. You can submit once it finishes; its outcome appears as a notice.') : null,
  v.error ? h('p', { class: 'hive-dialog-error', role: 'alert' }, v.error) : null,
  h('footer', { class: 'hive-dialog-foot' },
    h('button', { type: 'button', class: 'hive-btn', onclick: () => closeDialog(ui), 'data-focus-key': 'dialog-cancel' }, 'Cancel'),
    h('button', { type: 'submit', class: 'hive-btn hive-btn-primary', disabled: working || (mode === 'adopt' && !tasks.length), 'data-focus-key': 'dialog-submit' },
      working ? (mode === 'new' ? 'Creating…' : 'Adding…') : (mode === 'new' ? 'Create hive' : 'Add task'))));

  return h('div', { class: 'hive-modal' }, dialog);
}
