import { h } from './dom.js';
import { countdown } from './countdown.js';
import { livePlan, previewBeads, compareProposals, describeChanges, isGhost, reorgScope, splitAllowed, placedByPreview } from './reorganise-plan.js';

// Owns the whole mapping from live cells to the Original / A / B view: A and
// B are rebased on the live cells each draw, and nothing is written until Apply.

export const SIDES = ['original', 'A', 'B'];
export const formKey = (cellId) => `reorg:${cellId}`;

export function sessionsOf(cell) {
  return Object.values(cell?.reorganise || {}).filter((s) => s?.rounds?.length);
}

const readyRounds = (s) => s.rounds.filter((r) => r.state === 'ready' && r.proposals);

export function switcherState(cell, form) {
  const sessions = sessionsOf(cell);
  if (!sessions.length) return null;
  const session = sessions.find((s) => s.headId === form?.headId) || sessions[0];
  const latest = session.rounds.at(-1);
  const ready = readyRounds(session);
  const fresh = !form || form.headId !== session.headId || form.latestId !== latest.id;
  const round = (!fresh && ready.find((r) => r.id === form.roundId)) || (latest.state === 'ready' ? latest : ready.at(-1)) || null;
  const side = !fresh && round && SIDES.includes(form.side) ? form.side : 'original';
  return { session, headId: session.headId, latest, round, side, ready, fresh };
}

export function reorganisedView(beads, state) {
  if (!state?.round || state.side === 'original') return null;
  const plan = state.round.proposals?.[state.side];
  if (!plan || !state.round.base) return null;
  const live = livePlan(beads, state.round.base, plan);
  if (!live.ok) return { beads, live, changed: new Set() };
  const shown = previewBeads(beads, live.scope, live.plan);
  const changed = new Set([
    ...shown.changes.reparents.map((r) => r.id),
    ...Object.keys(shown.beads).filter(isGhost),
    ...shown.changes.renames.map((r) => r.id),
  ]);
  return { beads: shown.beads, live, changes: shown.changes, changed, placed: placedByPreview(shown.beads, shown.changes) };
}

// The saved hexes a hidden-work pass of the preview starts from: the cells the
// proposal places keep the hex the full preview gave them, as Apply saves.
export function previewSaved(saved, view, positions) {
  return { ...saved, ...Object.fromEntries([...view.placed].filter((id) => positions[id]).map((id) => [id, positions[id]])) };
}

export function viewKey(cell, form) {
  const state = switcherState(cell, form);
  if (!state) return null;
  return [state.headId, state.round?.id || null, state.side, state.latest.id, state.latest.state];
}

const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function reorganisePanel(ctx, cell, beads, state) {
  if (!state) return null;
  const { ui, send } = ctx;
  const k = formKey(cell.id);
  const form = ui.form(k) || {};
  const head = beads[state.headId];
  const title = head?.title || state.headId;
  const set = (patch) => ui.setForm(k, { ...form, headId: state.headId, latestId: state.latest.id, roundId: state.round?.id || null, side: state.side, ...patch });
  const busy = ['hive-reorg-apply', 'hive-reorg-revise', 'hive-reorg-cancel'].some((t) => ctx.busy(t));
  const generating = state.latest.state === 'generating';
  const failed = state.latest.state === 'failed';
  const req = state.latest.request;
  const shown = state.side === 'original' ? null : reorganisedView(beads, state);
  const plans = state.round?.proposals;
  const scopeLive = plans && state.round.base ? livePlan(beads, state.round.base, plans.A) : null;
  const n = state.round ? state.session.rounds.indexOf(state.round) + 1 : 0;
  const send2 = (msg, done) => send({ cellId: cell.id, headId: state.headId, ...msg }, { onReply: (frame) => {
    if (!frame.ok) ctx.notice(frame.error || 'That did not work.', { severity: 'error' });
    else done?.(frame);
  } });
  const confirm = () => {
    if (state.side === 'original') send2({ type: 'hive-reorg-cancel' }, () => ui.setForm(k, null));
    else send2({ type: 'hive-reorg-apply', roundId: state.round.id, side: state.side }, (frame) => {
      ui.setForm(k, null);
      if (frame.warnings?.length) ctx.notice(frame.warnings.join(' '), { severity: 'info' });
      if (frame.rebased) ctx.notice('Applied, keeping the changes made while comparing.', { severity: 'info' });
    });
  };
  const revise = () => {
    const text = (form.feedback || '').trim();
    if (!text) { ctx.notice('Say what to change about these proposals.'); return; }
    send2({ type: 'hive-reorg-revise', feedback: text, side: state.side === 'original' ? null : state.side, roundId: state.round?.id || null }, () => set({ feedback: '', side: 'original' }));
  };
  const cancel = () => send2({ type: 'hive-reorg-cancel' }, () => ui.setForm(k, null));
  const retry = () => send2({ type: 'hive-reorg-revise', roundId: state.latest.id });
  const regenerate = () => send2({ type: 'hive-reorg-revise', feedback: 'The work changed while comparing. Make a fresh pair for the cluster as it is now.', roundId: state.round?.id || null }, () => set({ side: 'original' }));
  const status = generating
    ? h('p', { class: 'hive-muted', role: 'status' }, n ? 'Drafting a revised pair…' : 'Drafting two proposals…')
    : failed
      ? h('p', { class: 'hive-warning', role: 'alert' }, `The proposals could not be made: ${state.latest.error || 'unknown error'}`, ' ', h('button', { type: 'button', class: 'hive-link-btn', onclick: retry, disabled: busy }, 'Try again'))
      : null;
  const switcher = state.round ? h('div', { class: 'hive-segmented hive-reorg-switch', role: 'group', 'aria-label': 'Show the cluster as' },
    SIDES.map((side) => h('button', {
      type: 'button', 'aria-pressed': String(state.side === side), 'data-focus-key': `reorg-side:${side}`,
      onclick: () => set({ side }),
    }, side === 'original' ? 'Original' : side))) : null;
  const rounds = state.ready.length > 1 ? h('label', { class: 'hive-reorg-round' }, 'Round ',
    h('select', { 'data-focus-key': 'reorg-round', onchange: (e) => set({ roundId: e.target.value }) },
      state.ready.map((r) => h('option', { value: r.id, selected: r.id === state.round?.id }, `${state.session.rounds.indexOf(r) + 1}${r.feedback ? `: “${r.feedback.slice(0, 40)}${r.feedback.length > 40 ? '…' : ''}”` : ''}`)))) : null;
  const plan = shown ? plans[state.side] : null;
  const about = shown
    ? [h('p', { class: 'hive-reorg-summary' }, h('strong', {}, `${state.side}: `), plan.summary, ' ', h('span', { class: 'hive-muted' }, shown.live.ok ? `It ${describeChanges(shown.live.changes)}` : '')),
      shown.live.ok ? h('ul', { class: 'hive-reorg-clusters' }, shown.live.plan.clusters.map((c) => h('li', {}, h('strong', {}, c.title), ` (${c.cells.length}) — ${c.rationale}`))) : h('p', { class: 'hive-warning' }, `This proposal no longer fits: ${shown.live.errors.join(' ')}`),
      shown.live.stale ? h('p', { class: 'hive-warning' }, 'The cluster changed since this proposal: applying it uses the rebased version, or ', h('button', { type: 'button', class: 'hive-link-btn', onclick: regenerate, disabled: busy || generating }, 'Regenerate'), '.') : null]
    : plans && scopeLive?.scope ? h('p', { class: 'hive-muted' }, compareProposals(scopeLive.scope, plans.A, plans.B).join(' ')) : null;
  const deadline = req?.state === 'open' && req.expiresAt
    ? h('p', { class: 'hive-muted hive-reorg-deadline' }, `Choose by ${clock(req.expiresAt)} (`, countdown(req.expiresAt), '). If nothing is chosen, the cluster stays as it is.')
    : null;
  const open = ui.reorgDetailsOpen?.() === true;
  const attention = Boolean(shown && (!shown.live.ok || shown.live.stale));
  const detailsId = `hive-reorg-details-${cell.id}`;
  const info = h('button', {
    type: 'button', class: `hive-reorg-info${attention ? ' is-attention' : ''}`, 'aria-expanded': String(open), 'aria-controls': detailsId,
    'aria-label': `${open ? 'Hide' : 'Show'} what the proposals change${attention ? ' (needs attention)' : ''}`,
    title: open ? 'Hide the details' : 'Show what the proposals change, and give feedback',
    'data-focus-key': 'reorg-info', onclick: () => ui.setReorgDetailsOpen?.(!open),
  }, h('span', { class: 'hive-reorg-info-glyph', 'aria-hidden': 'true' }, 'i'));
  const details = open ? h('div', { class: 'hive-reorg-details', id: detailsId },
    h('div', { class: 'hive-reorg-head' },
      h('h3', {}, `Reorganise ${title}`),
      rounds),
    about,
    deadline,
    state.round ? h('div', { class: 'hive-reorg-feedback' },
      h('textarea', { rows: '2', value: form.feedback || '', placeholder: 'What should change? A comment makes a revised pair.', 'aria-label': 'Feedback on these proposals', 'data-focus-key': 'reorg-feedback', oninput: (e) => ui.patchForm(k, { headId: state.headId, latestId: state.latest.id, feedback: e.target.value }) }),
      h('button', { type: 'button', class: 'hive-btn', onclick: revise, disabled: busy || generating }, 'Revise')) : null) : null;
  const unfit = shown && !shown.live.ok;
  const sep = () => h('span', { class: 'hive-reorg-sep', 'aria-hidden': 'true' });
  return h('aside', { class: 'hive-reorg', role: 'region', 'aria-label': `Reorganise ${title}`, onwheel: (e) => e.stopPropagation(), onpointerdown: (e) => e.stopPropagation() },
    details,
    status || state.session.error ? h('div', { class: 'hive-reorg-status' }, status,
      state.session.error ? h('p', { class: 'hive-warning', role: 'alert' }, state.session.error) : null) : null,
    h('div', { class: 'hive-reorg-bar' },
      switcher,
      switcher ? sep() : null,
      info,
      sep(),
      state.round && state.side !== 'original'
        ? h('button', { type: 'button', class: 'hive-btn hive-btn-primary', onclick: confirm, disabled: busy || unfit, 'aria-label': `Apply ${state.side}`, title: unfit ? 'This proposal no longer fits the cluster. Open the details (i) for why.' : `Apply proposal ${state.side}`, 'data-focus-key': 'reorg-action' }, 'Apply')
        : h('button', { type: 'button', class: 'hive-btn', onclick: cancel, disabled: busy, title: state.round ? 'Leave the cluster as it is' : undefined, 'data-focus-key': 'reorg-action' }, state.round ? 'Cancel' : 'Stop')));
}

export function startReorganise(ctx, cell, headId) {
  ctx.ui.setForm(formKey(cell.id), { headId, side: 'original' });
  ctx.send({ type: 'hive-reorg-start', cellId: cell.id, headId }, { onReply: (frame) => {
    if (!frame.ok) ctx.notice(frame.error || 'Hive could not start a reorganisation.', { severity: 'error' });
  } });
}

export function canReorganise(cell, bead, beads) {
  if (!cell?.enabled || cell.snapshot || cell.retired || !bead || bead.kind !== 'workstream' || bead.status === 'closed' || bead.id === cell.rootBeadId) return false;
  if (cell.reorganise?.[bead.id] || !beads) return true;
  const scope = reorgScope(beads, bead.id);
  return Boolean(scope && splitAllowed(scope));
}
