import { openHivePopover, refreshHivePopover, disposeHivePopover } from './hive-popover.js';
import { cellMetrics } from './cell-metrics.js';
import { renderRelatedBeads } from './conversation.js';
import { confirmHive } from './confirm-dialog.js';
import { settingsModal, settingsButton } from './settings-view.js';
import { capacityControl } from './capacity-control.js';
import { subtreeMembers } from './region-attachments.js';
import { hiddenWork } from './region-visibility.js';
import { bindMapSearch, searchReveals, rankBeads } from './map-search.js';
import { mapInputs } from './view-inputs.js';
import { placedBeads, placedLayout } from './placements.js';
import { h, syncChildren } from './dom.js';
import { renderHexMap } from './hex-grid.js';
import { toPixel, pixelBounds, key } from './hex-layout.js';
import { layoutCell, groupRegions } from './cell-layout.js';
import { normalAspect } from './hex-layout.js';
import { previewMove, planMove, planReveal, membersOf, createDragPlanner, planHide, planHiveReveal, planReparent } from './cell-move.js';
import { layoutBase, stackable } from './layout-base.js';
import { archiveHidden, activeKids, reorganisedPlaces } from './archive-layout.js';
import { groupClosed, archiveReply, closedButton } from './workstream-view.js';
import {
  overviewCells, cellName, cellCounts, countsSentence, agentSummary, capturedAgentSummary, queenNeedsAttention, queenNotResponding, queenStopped, queenSuspended, sessionLabel,
} from './model.js';
import { cellMenuEntries } from './cell-menu.js';
import { beadPullRequests } from './pr-view.js';
import { attentionEl, noticesEl } from './widgets.js';
import { hiveTile } from './hive-shape.js';
import { isRetired, overviewPlaces, outcomeMark } from './retired.js';
import { globalInbox } from './global-inbox.js';
import { cellDialog, openCellDialog } from './cell-dialog.js';
import { canRenameBead, startBeadRename } from './cell-settings.js';
import { switcherState, reorganisedView, reorganisePanel, startReorganise, canReorganise, formKey as reorgKey } from './reorganise-view.js';
import { isNewCluster } from './reorganise-plan.js';
import { rememberDrawn } from './drawn-layout.js';
import {
  beadTile, relationsFor, describeRelations, legend, cellPanels, launchState,
} from './cell-view.js';

const BEAD_SIZE = 60;
const CELL_SIZE = 92;

function cellTile(ctx, cell) {
  const { hive, graph } = ctx;
  const name = cellName(graph, cell);
  const root = cell.rootBeadId ? hive.beads[cell.rootBeadId] : null;
  const { work: counts, needs, prNeeds, working, held, toRead, toAnswer, pickup, pickupTooltip } = cellMetrics(ctx, cell);
  const goal = String(root?.goal || '').trim();
  const launch = launchState(hive, cell);
  let queen;
  let warn = false;
  if (cell.snapshot) {
    const q = cell.snapshot.sessions?.[cell.snapshot.queenSessionId];
    const captured = q ? capturedAgentSummary([q], 'Captured queen') : null;
    queen = captured ? `Captured snapshot. ${captured.text}` : 'Captured snapshot';
  } else if (cell.queenSessionId) {
    const live = agentSummary(graph, [cell.queenSessionId], 'Queen');
    queen = queenSuspended(graph, cell) ? `Queen ${sessionLabel(graph, cell.queenSessionId)}: stopped or suspended` : queenStopped(graph, cell) ? `Queen ${sessionLabel(graph, cell.queenSessionId)}: stopped` : queenNotResponding(graph, cell) ? `Queen ${sessionLabel(graph, cell.queenSessionId)}: not responding` : queenNeedsAttention(graph, cell) ? `Queen ${sessionLabel(graph, cell.queenSessionId)}: waiting for input` : live.text;
  } else {
    queen = launch ? launch.text : 'Setup incomplete: no queen';
    warn = true;
  }
  const work = cell.retired ? `Retired, ${cell.retired.outcome}` : !cell.enabled ? 'Off' : counts.total ? `${counts.closed} of ${counts.total} closed` : 'No work yet';
  const detail = cell.enabled ? countsSentence(counts) : work;
  // What each side still owes the other, so it stays in reach from here.
  const counters = [
    { kind: 'inbox', count: cell.retired ? 0 : toRead, label: 'Inbox' },
    { kind: 'queen', count: cell.retired ? 0 : toAnswer, label: 'Waiting for queen' },
    { kind: 'needs', count: cell.retired ? 0 : needs - prNeeds, label: 'Needs you' },
    { kind: 'answered', count: pickup, label: 'Answered, waiting to be picked up', tooltip: pickupTooltip },
    { kind: 'pr', count: cell.retired ? 0 : prNeeds, label: 'PR needs review or merge' },
    { kind: 'progress', count: working, label: 'Working', tooltip: `${working} working` },
    { kind: 'held', count: held, label: 'Held, not working', tooltip: `${held} held, not working` },
  ];
  const owed = [needs - prNeeds ? `${needs - prNeeds} need your input` : '', prNeeds ? `${prNeeds} PR${prNeeds === 1 ? ' needs' : 's need'} review or merge` : '', toRead ? `${toRead} from the queen to read` : '', toAnswer ? `${toAnswer} awaiting the queen` : '', pickup ? pickupTooltip : ''].filter(Boolean).join(', ');
  const pos = { q: cell.position?.q ?? 0, r: cell.position?.r ?? 0 };
  const { x, y } = toPixel(pos, CELL_SIZE);
  return {
    id: cell.id,
    x,
    y,
    local: pos,
    titleText: name,
    titleLines: 3,
    titlePx: 13,
    sub: warn ? ['No queen yet'] : [],
    counters,
    badge: !cell.enabled || !counts.total ? work : null,
    progress: cell.enabled && counts.total ? { done: counts.closed, total: counts.total } : null,
    lineHeight: 16,
    classes: `hive-cell${cell.retired ? ' is-retired' : (cell.enabled ? '' : ' is-off')}${warn ? ' needs-queen' : ''}${cell.snapshot ? ' is-snapshot' : ''}`,
    mark: cell.retired ? outcomeMark(cell.retired) : null,
    ariaLabel: `${name}. ${working} working, ${held} held, not working. ${goal ? `Description: ${goal}. ` : ''}${detail}. ${owed ? `Attention: ${owed}. ` : ''}${queen}. Enter opens the hive; Shift and an arrow key moves it.`,
    title: false,
    info: { name, goal, detail, owed, queen, activity: cell.workActivity || [], activitySummary: `${working} working, ${held} held, not working`, beads: hive.beads, graph },
  };
}

// Cell positions with moves still being saved applied, swapping as the server
// does when a hive is dropped on another.
function placedCells(cells, placements) {
  const at = new Map(cells.filter((c) => !isRetired(c)).map((c) => [c.id, { q: c.position?.q ?? 0, r: c.position?.r ?? 0 }]));
  for (const p of placements) {
    if (p.kind !== 'cell' || !at.has(p.cellId)) continue;
    const from = at.get(p.cellId);
    for (const [id, pos] of at) if (id !== p.cellId && pos.q === p.position.q && pos.r === p.position.r) at.set(id, from);
    at.set(p.cellId, p.position);
  }
  const moved = cells.map((c) => (isRetired(c) ? c : { ...c, position: at.get(c.id) }));
  const places = overviewPlaces(moved);
  return moved.map((c) => ({ ...c, position: places.get(c.id) }));
}

function focusTile(id) {
  document.querySelector(`.hive-canvas [data-tile-id="${CSS.escape(id)}"]`)?.focus();
}

// The actions for one workstream heading, as a menu over the map. Arrow
// keys, Home and End move between items; Enter or Space picks one; Escape,
// Tab or a click outside closes it. Focus then goes back to the heading,
// unless the click was on another control outside the map, which keeps its
// own action and focus.
// The watcher for presses outside the menu has one owner. Every render
// starts by dropping the menu's listeners, and a drawn menu adds them again.
// A press already under way keeps its own listeners and timers while the
// menu is still drawn; a finished render without the menu, or the view
// unmounting, cancels all of it.
//
// A press outside the menu and its map backdrop closes the menu once that
// press's click arrives, before the clicked control's own handler runs, but
// without redrawing: the control keeps its action and focus, and any redraw
// it causes no longer shows the menu. A redraw follows on the next task if
// nothing else drew. A press with no click (a drag, or a cancelled touch)
// closes it shortly after the press ends; a context menu outside closes it
// at once.
const CLICK_WAIT = 600;
const menuWatch = { base: null, press: null, drawn: false };

function dropBase() {
  menuWatch.base?.();
  menuWatch.base = null;
}

function endPress() {
  const press = menuWatch.press;
  menuWatch.press = null;
  press?.stop();
}

export function menuRenderStart() {
  dropBase();
  menuWatch.drawn = false;
}

export function menuRenderEnd() {
  if (!menuWatch.drawn) endPress();
}

export function disposeMenuWatch() {
  dropBase();
  endPress();
  menuWatch.drawn = false;
}

function startPress(close, now) {
  const listeners = [];
  const timers = new Set();
  const on = (type, fn) => { document.addEventListener(type, fn, true); listeners.push([type, fn]); };
  const wait = (fn, ms) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
  };
  const stop = () => {
    for (const [type, fn] of listeners.splice(0)) document.removeEventListener(type, fn, true);
    for (const t of timers) clearTimeout(t);
    timers.clear();
  };
  const press = { stop };
  const finish = () => {
    stop();
    close.quiet();
    wait(() => {
      if (menuWatch.press === press) menuWatch.press = null;
      close.redraw();
    }, 0);
  };
  menuWatch.press = press;
  if (now) {
    finish();
    return;
  }
  on('click', finish);
  on('pointercancel', finish);
  on('pointerup', () => wait(finish, CLICK_WAIT));
}

function watchMenu(menu, close) {
  dropBase();
  menuWatch.drawn = true;
  const inside = (evt) => evt.composedPath().some((el) => el === menu || el.classList?.contains('hive-wsmenu-backdrop'));
  const onDown = (evt) => {
    if (inside(evt)) return;
    endPress();
    startPress(close, evt.type === 'contextmenu');
  };
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('contextmenu', onDown, true);
  menuWatch.base = () => {
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('contextmenu', onDown, true);
  };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// What a reveal will do, for the warning before it is saved.
function revealWarning(plan, allClosed) {
  const verb = 'Fitting this work back';
  const things = (n) => plural(n, allClosed ? 'closed item' : 'item', allClosed ? 'closed items' : 'items');
  if (!plan.shift) return `${verb} will place ${things(plan.crowded)} next to this cluster, because their hexes are now in use.`;
  return `${verb} will move this cluster ${plural(plan.shift, 'hex', 'hexes')} to make room for ${things(plan.crowded)}. Some ${allClosed ? 'closed items' : 'items'} may also be placed in new spots within the cluster.`;
}

function entryItem(entry, onPick) {
  const attrs = { role: 'menuitem', class: 'hive-wsmenu-item hive-wsmenu-entry', tabindex: '-1', 'data-focus-key': `wsmenu:${entry.key}`, dataset: { menuEntry: entry.kind }, title: entry.title || null };
  const body = [h('span', { class: 'hive-wsmenu-label' }, entry.label), entry.reason || entry.note ? h('span', { class: 'hive-wsmenu-note' }, entry.reason || entry.note) : null];
  if (entry.disabled) return h('button', { type: 'button', ...attrs, 'aria-disabled': 'true' }, body);
  if (entry.href) return h('a', { ...attrs, href: entry.href, ...(entry.kind === 'pr' ? { target: '_blank', rel: 'noopener noreferrer' } : {}), onclick: () => onPick(entry), onkeydown: (e) => { if (e.key === ' ') { e.preventDefault(); e.target.click?.(); } } }, body);
  return h('button', { type: 'button', ...attrs, onclick: () => onPick(entry) }, body);
}

function menuEntriesFor(ctx, cell, bead) {
  if (!bead || cell.snapshot) return [];
  const prs = bead.kind === 'workstream' ? [] : beadPullRequests(ctx, bead);
  return cellMenuEntries({ graph: ctx.graph, cell, bead, prs });
}

function workstreamMenu({ title, at, arranging, fitLabel, confirm, entries = [], onEntry, onFit, onConfirm, onRename, onReorganise, onCloseRequest, onArchive, archiveLabel, onClose, onDismiss }) {
  const extra = (key, label, fn) => (fn ? h('button', {
    type: 'button',
    role: 'menuitem',
    class: 'hive-wsmenu-item',
    tabindex: '-1',
    'data-focus-key': `wsmenu:${key}`,
    onclick: fn,
  }, label) : null);
  const items = confirm ? [
    h('button', {
      type: 'button',
      role: 'menuitem',
      class: 'hive-wsmenu-item',
      tabindex: '-1',
      'aria-disabled': arranging ? 'true' : null,
      'data-focus-key': 'wsmenu:confirm',
      onclick: () => { if (!arranging) onConfirm(); },
    }, arranging ? 'Moving…' : confirm.action),
    h('button', {
      type: 'button',
      role: 'menuitem',
      class: 'hive-wsmenu-item',
      tabindex: '-1',
      'data-focus-key': 'wsmenu:cancel',
      onclick: onClose,
    }, 'Cancel'),
  ] : [
    ...entries.map((entry) => entryItem(entry, onEntry)),
    fitLabel ? h('button', {
      type: 'button',
      role: 'menuitem',
      class: 'hive-wsmenu-item',
      tabindex: '-1',
      'aria-disabled': arranging ? 'true' : null,
      'data-focus-key': 'wsmenu:fit',
      onclick: () => { if (!arranging) onFit(); },
    }, fitLabel) : null,
    extra('rename', 'Rename…', onRename),
    extra('reorganise', 'Reorganise…', onReorganise),
    extra('close-request', 'Ask queen to close', onCloseRequest),
    extra('archive', archiveLabel, onArchive),
  ].filter(Boolean);
  if (!items.length) return null;
  const move = (evt) => {
    const i = items.indexOf(document.activeElement);
    let next = null;
    if (evt.key === 'ArrowDown') next = (i + 1) % items.length;
    else if (evt.key === 'ArrowUp') next = (i - 1 + items.length) % items.length;
    else if (evt.key === 'Home') next = 0;
    else if (evt.key === 'End') next = items.length - 1;
    if (next !== null) {
      evt.preventDefault();
      items[next].focus();
    } else if (evt.key === 'Escape' || evt.key === 'Tab') {
      evt.preventDefault();
      evt.stopPropagation();
      onClose();
    }
  };
  const close = (evt) => { evt.preventDefault(); evt.stopPropagation(); onClose(); };
  const menu = h('div', {
    class: 'hive-wsmenu',
    role: 'menu',
    'aria-label': `Actions for ${title}`,
    style: { left: `max(8px, min(${Math.round(at.x)}px, calc(100% - 20em)))`, top: `max(8px, min(${Math.round(at.y)}px, calc(100% - ${confirm ? 13 : 1 + items.length * 2.4 + entries.filter((e) => e.reason || e.note).length * 1.4}em)))` },
    onkeydown: move,
    onwheel: (e) => e.stopPropagation(),
    oncontextmenu: (e) => e.preventDefault(),
  }, confirm ? h('p', { class: 'hive-wsmenu-warning', role: 'alert' }, confirm.text) : null, items);
  watchMenu(menu, onDismiss);
  if (entries.length) globalThis.requestAnimationFrame?.(() => {
    const box = menu.offsetParent?.getBoundingClientRect?.();
    const r = menu.getBoundingClientRect?.();
    if (box && r && r.bottom > box.bottom - 8) menu.style.top = `${Math.max(8, Math.round(box.height - r.height - 8))}px`;
  });
  return [
    h('div', { class: 'hive-wsmenu-backdrop', 'aria-hidden': 'true', onpointerdown: close, oncontextmenu: close, onwheel: (e) => e.stopPropagation() }),
    menu,
  ];
}

function overviewMap(ctx, shown, { retiredCount, showRetired } = {}) {
  const { hive, ui, api } = ctx;
  const cells = placedCells(shown, ui.placements());
  const items = cells.map((c) => {
    const item = cellTile(ctx, c);
    item.onInfo = anchor => openHivePopover(item.info, anchor, ui);
    return item;
  });
  const box = pixelBounds(items.length ? items.map((i) => i.local) : [{ q: 0, r: 0 }], CELL_SIZE);
  let map = null;
  const enter = (id) => ui.openCell(id, map?.el.hiveTileRect(id) || null);
  map = renderHexMap({
    viewKey: 'overview',
    viewControls: [retiredCount ? h('button', { type: 'button', class: 'hive-zoom-btn', onclick: () => ui.setShowRetired(!showRetired), 'aria-pressed': showRetired ? 'true' : 'false', 'data-focus-key': 'show-retired', title: showRetired ? 'Hide retired hives from this map' : 'Show retired hives on this map' }, `Show retired (${retiredCount})`) : null],
    storage: api?.storage,
    size: CELL_SIZE,
    tile: hiveTile(CELL_SIZE),
    className: 'is-hives',
    items,
    occupied: new Set(items.map((i) => key(i.local))),
    bounds: { x: box.x, y: box.y, w: box.width, h: box.height },
    selectedId: ui.highlightedCell(),
    maxFit: 1.3,
    ariaLabel: 'Hives, one per task. Position is only your own arrangement.',
    onClick: enter,
    onActivate: enter,
    onSelect: enter,
    onMove: (id, position) => cells.find((c) => c.id === id)?.retired ? null : ui.sendPlacement({ type: 'hive-cell-move', cellId: id, position }, { kind: 'cell', cellId: id, position }),
    onBackground: () => ui.clearHighlight(),
    onDragState: (on) => ui.setDragging(on),
    claimDrag: api?.claimDrag ? (el) => api.claimDrag(el) : null,
    overlay: [
      !cells.length ? h('p', { class: 'hive-stage-empty' }, 'No hives yet. Create one, or add a task that is already on the board.') : null,
    ],
  });
  bindMapSearch({ ctx, map, ids: cells.map(c => c.id), findMatches: (latest, query) => {
    if (!query.trim()) return [];
    return cells.filter(c => {
      const beads = Object.values(latest.hive.beads).filter(b => b.id === c.rootBeadId || belongsTo(latest.hive.beads, b, c.rootBeadId));
      return rankBeads(beads, query).length || cellName(latest.graph, c).toLowerCase().includes(query.trim().toLowerCase());
    }).map(c => ({ id: c.id, field: 'title' }));
  }, exactMatch: (latest, id) => {
    const bead = latest.hive.beads[id];
    return bead ? cells.find(c => c.rootBeadId === id || belongsTo(latest.hive.beads, bead, c.rootBeadId))?.id || null : null;
  } });
  return h('section', { class: 'hive-stage', 'aria-label': 'Hives' }, map.el);
}

function cellMap(ctx, cell, related = null, previous = null) {
  const graphBeads = ctx.hive.beads;
  const beads = placedBeads(cell.id, graphBeads, ctx.ui.placements());
  if (beads !== graphBeads) ctx = { ...ctx, hive: { ...ctx.hive, beads } };
  const reorgState = switcherState(cell, ctx.ui.form(reorgKey(cell.id)));
  const reorgView = reorganisedView(beads, reorgState);
  const previewing = Boolean(reorgView?.live?.ok);
  if (previewing) ctx = { ...ctx, hive: { ...ctx.hive, beads: reorgView.beads } };
  const { hive, ui, send, api } = ctx;
  const archived = archiveHidden({ beads: hive.beads, rootId: cell.rootBeadId, archived: cell.archived || {} });
  const kids = activeKids(hive.beads, archived);
  const saved = placedLayout(cell.id, cell.beadLayout || {}, ui.placements());
  if (previewing) {
    for (const id of reorgView.placed) delete saved[id];
    Object.assign(saved, reorganisedPlaces({ beads: hive.beads, rootId: cell.rootBeadId, saved, aspect: cell.arrangeAspect, style: cell.layoutStyle, archived: cell.archived || {}, ids: reorgView.placed }));
  }
  const closed = new Set(Object.values(hive.beads).filter(stackable).map((b) => b.id));
  const snapshotComplete = hive.backend?.snapshotComplete ?? !hive.backend?.snapshotError;
  const known = snapshotComplete && Array.isArray(hive.backend?.snapshotBeadIds) ? new Set(hive.backend.snapshotBeadIds) : null;
  const detachedPinned = new Set([...ui.detachedRegions(cell.id)].filter((id) => !known || known.has(id)));
  let layout = layoutCell({ kids, rootId: cell.rootBeadId, saved, aspect: cell.arrangeAspect, style: cell.layoutStyle, yieldIds: closed, detachedPinned, snapshotComplete, fallback: Boolean(cell.layoutWarning) });
  const base = layoutBase({ beads: hive.beads, rootId: cell.rootBeadId, saved, aspect: cell.arrangeAspect, style: cell.layoutStyle, hidden: [...archived] });
  const selected = ui.selectedBeadId();
  const heads = new Set(layout.groupHeads);
  const hiveHiding = ui.hideDoneForHive(cell.id);
  const hiding = hiveHiding ? [cell.rootBeadId, ...heads] : [];
  const { hidden: searchHidden, counts: hiddenCounts } = hiddenWork(hive, layout, kids, hiding);
  const searchIds = [...layout.order];
  const hidden = searchReveals(ui, cell.id) ? new Set() : searchHidden;
  if (hidden.size) layout = layoutCell({ kids, rootId: cell.rootBeadId, saved, aspect: cell.arrangeAspect, style: cell.layoutStyle, yieldIds: closed, hidden, detachedPinned, snapshotComplete, fallback: Boolean(cell.layoutWarning) });
  ui.setDetachedRegions(cell.id, layout.detachedPinned);
  rememberDrawn(ui, cell.id, previewing ? null : { base, positions: Object.fromEntries(layout.order.filter((id) => !hidden.has(id) && !saved[id] && layout.positions[id]).map((id) => [id, { ...layout.positions[id] }])) });
  const items = layout.order.filter((id) => !hidden.has(id)).map((id) => {
    const p = layout.positions[id];
    const { x, y } = toPixel(p, BEAD_SIZE);
    const tile = beadTile(ctx, hive.beads[id], { cellId: cell.id, layout, local: p, x, y, ox: 0, oy: 0, hiddenCount: hiddenCounts.get(id) || 0 }, kids);
    if (related?.ids.has(id)) { tile.classes = `${tile.classes || ''} is-conversation-related`; tile.ariaLabel += '; Related to conversation'; }
    return tile;
  });
  const visible = new Set(items.map(it => it.id));
  const drawRelated = () => {
    if (!related) return;
    renderRelatedBeads(related, id => visible.has(id)
        ? h('button', { type: 'button', class: 'hive-chip hive-related-chip', 'data-focus-key': `related:${id}`, title: `Locate ${hive.beads[id].title || id} on the map`, onclick: e => { e.stopPropagation(); focusTile(id); } }, hive.beads[id].title || id)
        : h('span', { class: 'hive-chip hive-related-hidden' }, `${hive.beads[id].title || id} (${hidden.has(id) ? 'hidden by Hide done' : 'not shown on map'})`));
  };
  drawRelated();
  const preview = (id, target) => previewMove({ layout, kids, id, target, hidden, saved });
  let draggedId = null, dragPlanner = null;
  const startDrag = (id) => {
    draggedId = id;
    dragPlanner = createDragPlanner({ layout, kids, rootId: cell.rootBeadId, saved, aspect: cell.arrangeAspect, id, hidden, yieldIds: closed }, { previewOnly: true });
  };
  const reparentPlan = (id, target, full = true) => readOnly || !writable ? null : planReparent({ layout, kids, beads: hive.beads, rootId: cell.rootBeadId, saved, aspect: cell.arrangeAspect, id, target, hidden, yieldIds: closed, full });
  const dragPreview = (id, target) => {
    if (draggedId !== id) startDrag(id);
    return reparentPlan(id, target, false) || dragPlanner(target);
  };
  const drawn = { ...layout, positions: Object.fromEntries(Object.entries(layout.positions).filter(([id]) => !hidden.has(id))) };
  const regionStyle = { colours: cell.workstreamColours, shades: cell.workstreamShades, closed };
  const positions = Object.values(drawn.positions);
  const box = pixelBounds(positions.length ? positions : [{ q: 0, r: 0 }], BEAD_SIZE);
  const trim = BEAD_SIZE * 0.5;
  const rel = relationsFor(hive, layout.order, hidden);
  const present = new Set(layout.order);
  // Arrange resets any positions set by hand here and packs the comb to the
  // shape of the map as it is now, and only when pressed: the shape is stored
  // with the hive, so resizing the window or the panels never moves anything.
  // While a reset is in flight it is disabled, so clicks never queue repeats.
  const savedHere = Object.keys(saved).filter((id) => present.has(id));
  const arranging = ctx.busy('hive-bead-move');
  const arrange = async () => {
    if (ctx.busy('hive-bead-move')) return;
    const r = map.el.getBoundingClientRect();
    const aspect = r.width > 0 && r.height > 0 ? normalAspect(r.width / r.height) : null;
    if (!savedHere.length && (aspect === null || aspect === normalAspect(cell.arrangeAspect))) {
      ctx.notice('This hive is already arranged to fit the map as it is now.', { severity: 'info' });
      return;
    }
    if (savedHere.length && !await confirmHive('Rearrange this hive to fit the map as it is now? Positions you set here are reset. Links are not changed.')) return;
    send({ type: 'hive-bead-move', cellId: cell.id, positions: Object.fromEntries(savedHere.map((id) => [id, null])), ...(aspect === null ? {} : { aspect }) });
  };
  const menuForm = ui.form('wsMenu');
  const menuHead = menuForm?.cellId === cell.id && visible.has(menuForm.headId) && !hidden.has(menuForm.headId) ? menuForm.headId : null;
  const closeMenu = () => {
    ui.setForm('wsMenu', null);
    if (menuForm?.globalDone) document.querySelector(`[data-focus-key="hide-done:${cell.id}"]`)?.focus();
    else if (menuHead) focusTile(menuHead);
  };
  const dismissMenu = {
    quiet: () => {
      const open = ui.form('wsMenu');
      if (open?.cellId === menuForm?.cellId && open?.headId === menuForm?.headId) ui.dropForm('wsMenu');
    },
    redraw: () => { if (!ui.form('wsMenu')) ui.setForm('wsMenu', null); },
  };
  const readOnly = Boolean(cell.retired) || previewing;
  const writable = cell.enabled && !cell.snapshot && !previewing;
  const homeTile = (id) => {
    const it = items.find((i) => i.id === id);
    const g = it && map.el.querySelector?.(`[data-tile-id="${CSS.escape(id)}"]`);
    g?.setAttribute('transform', `translate(${it.x.toFixed(1)} ${it.y.toFixed(1)})`);
  };
  const liveBeads = () => ctx.current?.hive?.beads || graphBeads;
  const profileNote = (beads, plan) => {
    if (beads[plan.beadId]?.hasWorkerProfile) return 'It keeps its own worker profile.';
    for (let at = beads[plan.destId]; at; at = beads[at.parentId]) if (at.kind === 'workstream' && at.hasWorkerProfile) return 'Workers launched on it from now on use that cluster’s worker profile.';
    return 'That cluster has no worker profile.';
  };
  const reparent = async (id, plan) => {
    homeTile(id);
    if (!plan.ok) { ctx.notice(plan.reason); return; }
    const beads = liveBeads();
    const bead = beads[plan.beadId];
    const dest = beads[plan.destId];
    const top = beads[plan.topId] || dest;
    const into = plan.destId === plan.topId ? '' : `, into ${dest.title || plan.destId}`;
    if (plan.cross && !await confirmHive(`Move “${bead.title || plan.beadId}” to the ${top.title || plan.topId} cluster${into}? It takes that cluster’s colour. ${profileNote(beads, plan)}${bead.assignee ? ' The worker holding it carries on and is told about the move.' : ''}`, { title: 'Move to another cluster', accept: 'Move', skipToday: 'hive:skip-cross-cluster-move' })) return;
    ui.sendPlacement(
      { type: 'hive-bead-reparent', cellId: cell.id, beadId: plan.beadId, parentId: plan.destId, expectedUpdatedAt: liveBeads()[plan.beadId]?.updatedAt ?? bead.updatedAt, positions: plan.positions, base, ...(plan.stack?.length ? { stack: plan.stack } : {}) },
      { kind: 'beads', cellId: cell.id, positions: plan.positions, parents: { [plan.beadId]: { from: bead.parentId, to: plan.destId } } },
      { onReply: (reply) => {
        if (!reply.ok) return;
        if (reply.warning) ctx.notice(reply.warning, { severity: 'info' });
        if (['failed', 'uncertain'].includes(reply.delivery?.state)) ctx.notice('Moved. Telling the queen needs attention.', { severity: 'error' });
      } },
    );
  };
  const save = (plan, onSaved) => readOnly ? ctx.notice(previewing ? 'Switch to Original to rearrange the map.' : 'This hive is retired. Reopen it to rearrange its work.') : ui.sendPlacement(
    { type: 'hive-bead-move', cellId: cell.id, positions: plan.positions, base, ...(plan.stack?.length ? { stack: plan.stack } : {}) },
    { kind: 'beads', cellId: cell.id, positions: plan.positions },
    { onSaved },
  );
  const hiveReveal = () => {
    const after = new Set();
    const back = new Set(hidden);
    return planHiveReveal({ layout, kids, rootId: cell.rootBeadId, saved, aspect: cell.arrangeAspect, back, hidden: after, yieldIds: closed, edges: hive.edges });
  };
  const setHiveHiding = (on, plan) => {
    if (plan.detachedPinned) ui.setDetachedRegions(cell.id, plan.detachedPinned);
    ui.setHideDoneForHive(cell.id, on);
  };
  const toggleHiveDone = (evt) => {
    if (arranging) return;
    if (hiveHiding) {
      const plan = hiveReveal();
      if (!plan.ok) { ctx.notice(plan.reason); return; }
      if (plan.same) setHiveHiding(false, plan);
      else {
        ui.setForm('wsMenu', { cellId: cell.id, globalDone: true, at: { x: evt.clientX, y: evt.clientY }, confirm: { text: 'Showing done work across this hive needs placement changes to make room.' } });
        document.querySelector('[data-focus-key="wsmenu:confirm"]')?.focus();
      }
      return;
    }
    const after = hiddenWork(hive, layout, kids, [cell.rootBeadId, ...heads]).hidden;
    const plan = planHide({ layout, kids, rootId: cell.rootBeadId, saved, aspect: cell.arrangeAspect, hidden: after, yieldIds: closed, keepSaved: true });
    if (!plan.ok) { ctx.notice(plan.reason); return; }
    ui.setForm('wsMenu', null);
    if (plan.same) setHiveHiding(true, plan); else save(plan, () => setHiveHiding(true, plan));
  };
  const confirmHiveReveal = () => {
    if (arranging) return;
    const plan = hiveReveal();
    ui.setForm('wsMenu', null);
    if (!plan.ok) ctx.notice(plan.reason);
    else if (plan.same) setHiveHiding(false, plan);
    else save(plan, () => setHiveHiding(false, plan));
    document.querySelector(`[data-focus-key="hide-done:${cell.id}"]`)?.focus();
  };
  const menuOpen = menuHead && hive.beads[menuHead]?.status !== 'closed';
  const menuClosed = menuHead && !menuOpen && hive.beads[menuHead]?.parentId === cell.rootBeadId && groupClosed(hive, menuHead);
  const canRequestClose = writable && !readOnly && menuOpen;
  const requestClose = () => {
    ui.setForm('wsMenu', null);
    send({ type: 'hive-bead-suggest-completion', cellId: cell.id, beadId: menuHead }, {
      onReply: (frame) => {
        if (!frame.ok) ctx.notice(frame.error || 'The completion suggestion could not be sent.', { severity: 'error' });
        else if (['failed', 'uncertain', 'no-queen'].includes(frame.delivery?.state)) ctx.notice('Suggestion saved. Delivery to the queen needs attention.', { severity: 'error' });
        else ctx.notice(frame.created ? 'Completion suggested to the queen.' : 'The queen already has this completion suggestion.');
      },
    });
  };
  const renameHead = () => {
    const bead = hive.beads[menuHead];
    ui.setForm('wsMenu', null);
    ui.setPane('details', { render: false });
    ui.selectBead(menuHead);
    startBeadRename(ctx, cell, bead);
  };
  const reorganiseHead = () => {
    ui.setForm('wsMenu', null);
    startReorganise(ctx, cell, menuHead);
  };
  const archiveGroup = () => {
    ui.setForm('wsMenu', null);
    send({ type: 'hive-ws-archive', cellId: cell.id, headId: menuHead }, { onReply: archiveReply(ctx) });
  };
  // Tiles drawn away from the hex they saved, because another tile saved it
  // too while closed work was hidden in some browser.
  const away = (headId) => [...membersOf(layout, kids, headId)].filter((id) => {
    const p = saved[id];
    return !hidden.has(id) && p && Number.isInteger(p.q) && Number.isInteger(p.r) && key(p) !== key(layout.positions[id]);
  });
  // Showing closed work again, or fitting tiles back, may need a move first.
  // That move is planned against the map as it is when it is confirmed.
  const reveal = () => {
    const back = new Set(away(menuHead));
    return { back, plan: planReveal({ layout, kids, rootId: cell.rootBeadId, saved, aspect: cell.arrangeAspect, headId: menuHead, back, hidden, yieldIds: closed }) };
  };
  const startReveal = () => {
    const { plan, back } = reveal();
    if (!plan.ok) {
      ui.setForm('wsMenu', null);
      ctx.notice(plan.reason);
      focusTile(menuHead);
    } else if (plan.same) {
      ui.setForm('wsMenu', null);
      focusTile(menuHead);
    } else {
      const allClosed = [...back].every((id) => closed.has(id));
      ui.setForm('wsMenu', { ...menuForm, confirm: { kind: 'fit', text: revealWarning(plan, allClosed) } });
      document.querySelector('[data-focus-key="wsmenu:confirm"]')?.focus();
    }
  };
  const confirmReveal = () => {
    const { plan } = reveal();
    ui.setForm('wsMenu', null);
    if (!plan.ok) ctx.notice(plan.reason);
    else if (!plan.same) save(plan);
    focusTile(menuHead);
  };
  const asked = menuHead && menuForm.confirm?.kind === 'fit' ? menuForm.confirm : null;
  const confirm = asked ? { text: String(asked.text || ''), action: 'Move and fit' } : null;
  const awayHere = menuHead && heads.has(menuHead) ? away(menuHead) : [];
  const fitLabel = awayHere.length ? (awayHere.every((id) => closed.has(id)) ? 'Fit closed work back' : 'Fit work back') : null;
  const menuEntries = menuHead ? menuEntriesFor(ctx, cell, hive.beads[menuHead]) : [];
  const pickEntry = (entry) => {
    if (entry.kind === 'diff') {
      ui.setForm('wsMenu', null);
      ui.inspect(entry.sessionId, { view: 'diff', mode: 'auto', prUrl: entry.prUrl || undefined });
    } else setTimeout(entry.kind === 'pr' ? closeMenu : () => ui.setForm('wsMenu', null), 0);
  };
  const openMenu = (headId, at) => {
    const current = ui.form('wsMenu');
    if (current?.cellId === cell.id && current.headId === headId) return;
    ui.setForm('wsMenu', { cellId: cell.id, headId, at });
    document.querySelector('.hive-wsmenu [role="menuitem"]')?.focus();
  };
  const keyOpen = Boolean(ui.form('key'));
  const map = renderHexMap({
    viewKey: `cell:${cell.id}`,
    storage: api?.storage,
    previousPositions: previous?.hiveTilePositions,
    size: BEAD_SIZE,
    items,
    occupied: new Set(positions.map(key)),
    bounds: { x: box.x + trim, y: box.y + trim, w: box.width - trim * 2, h: box.height - trim * 2 },
    selectedId: selected,
    maxFit: 1.6,
    relations: rel,
    describe: (id) => describeRelations(hive, rel, id),
    outlines: groupRegions(drawn, BEAD_SIZE, regionStyle),
    ariaLabel: 'Every cell in this hive, as a honeycomb. Each cluster has its own labelled region and outline. Child clusters are separate regions. Position is only your arrangement; neighbouring cells are not linked. Shift+F10 on an item or cluster for its actions.',
    onClick: (id) => { if (!isNewCluster(id)) ui.selectBead(id); },
    onActivate: id => {
      const item = items.find(item => item.id === id);
      if (item?.onMark) item.onMark(document.querySelector(`[data-tile-id="${CSS.escape(id)}"]`));
      else ui.selectBead(id);
    },
    onSelect: (id) => ui.selectBead(id),
    dragGroup: (id) => {
      if (readOnly || !layout.groupHeads.includes(id)) return null;
      const ids = subtreeMembers(layout,kids,id);
      return {ids:[...ids],outlines:layout.groupHeads.filter((head)=>ids.has(head))};
    },
    onDragStart: readOnly ? () => {} : startDrag,
    movePreview: dragPreview,
    regionPreview: (id, plan) => {
      const moves = Object.entries(plan.moves || {}).filter(([o]) => drawn.positions[o]);
      if (!moves.length) return null;
      const halo = plan.destId && layout.halo[plan.destId] != null ? { ...drawn.halo, [id]: layout.halo[plan.destId] } : drawn.halo;
      return groupRegions({ ...drawn, halo, positions: { ...drawn.positions, ...Object.fromEntries(moves) } }, BEAD_SIZE, regionStyle);
    },
    onDrop: (id, target) => {
      if (readOnly) return;
      const moving = reparentPlan(id, target);
      if (moving) { reparent(id, moving); return; }
      if (draggedId !== id) startDrag(id);
      const plan = dragPlanner.drop(target);
      if (!plan.ok) { ctx.notice(plan.reason); return; }
      if (!plan.same) {
        for (const [id, p] of Object.entries(plan.moves)) map.el.hiveTilePositions?.set(id, toPixel(p, BEAD_SIZE));
        save(plan);
      }
    },
    onContextMenu: previewing ? () => {} : openMenu,
    onMove: (id, pos) => {
      if (readOnly) return;
      const moving = reparentPlan(id, pos);
      if (moving) { reparent(id, moving); return; }
      const check = preview(id, pos);
      if (!check.ok) {
        ctx.notice(check.reason);
        return;
      }
      const plan = planMove({ layout, kids, rootId: cell.rootBeadId, saved, aspect: cell.arrangeAspect, id, target: pos, hidden, yieldIds: closed });
      if (!plan.ok) {
        ctx.notice(plan.reason);
        return;
      }
      if (plan.same) return;
      save(plan);
    },
    onBackground: () => {
      if (selected) ui.selectBead(null);
    },
    onDragState: (on) => ui.setDragging(on),
    claimDrag: api?.claimDrag ? (el) => api.claimDrag(el) : null,
    actions: cell.snapshot ? [] : [h('button', {
      type: 'button', class: 'hive-zoom-btn', onclick: arrange,
      disabled: readOnly || arranging || !layout.order.length,
      'data-focus-key': `arrange:${cell.id}`,
      title: savedHere.length ? 'Reset positions set by hand and arrange this hive to fit the map' : 'Arrange this hive to fit the map',
    }, arranging ? 'Arranging…' : 'Arrange')],
    viewControls: [
      !readOnly && writable && canReorganise(cell, beads[cell.rootBeadId], beads) ? h('button', {
        type: 'button', class: 'hive-zoom-btn', disabled: arranging,
        'data-focus-key': `reorganise-hive:${cell.id}`,
        onclick: () => startReorganise(ctx, cell, cell.rootBeadId),
      }, 'Reorganise hive…') : null,
      cell.snapshot ? null : h('button', {
        type: 'button', class: 'hive-zoom-btn', onclick: toggleHiveDone, disabled: arranging || !layout.order.length,
        'data-focus-key': `hide-done:${cell.id}`, 'aria-pressed': String(!hiveHiding),
        title: hiveHiding ? 'Show done work across this hive' : 'Hide done work across this hive',
      }, 'Show done'),
      cell.enabled && !cell.snapshot ? closedButton(ctx, cell, 'hive-zoom-btn') : null,
      h('button', {
        type: 'button', class: 'hive-zoom-btn', 'aria-pressed': String(keyOpen),
        'aria-expanded': String(keyOpen), 'data-focus-key': 'key',
        title: keyOpen ? 'Hide the map key' : 'Show the map key: marks, outlines and arrows',
        onclick: () => ui.setForm('key', keyOpen ? null : {}),
      }, 'Key'),
    ],
    overlay: [
      keyOpen && !reorgState ? h('div', { class: 'hive-key is-open', onwheel: (e) => e.stopPropagation() }, legend(Boolean(cell.snapshot))) : null,
      reorganisePanel(ctx, cell, beads, reorgState),
      menuHead ? workstreamMenu({
        title: hive.beads[menuHead]?.title || menuHead,
        at: menuForm.at || { x: 0, y: 0 },
        arranging,
        fitLabel,
        confirm,
        entries: menuEntries,
        onEntry: pickEntry,
        onRename: !readOnly && canRenameBead(cell, hive.beads[menuHead]) ? renameHead : null,
        onReorganise: !readOnly && canReorganise(cell, hive.beads[menuHead], hive.beads) ? reorganiseHead : null,
        onCloseRequest: canRequestClose ? requestClose : null,
        onArchive: writable && heads.has(menuHead) && menuClosed ? archiveGroup : null,
        archiveLabel: cell.archived?.[menuHead]?.shown ? 'Hide again' : 'Archive cluster',
        onFit: startReveal,
        onConfirm: confirmReveal,
        onClose: closeMenu,
        onDismiss: dismissMenu,
      }) : null,
      menuForm?.cellId === cell.id && menuForm.globalDone && menuForm.confirm ? workstreamMenu({
        title: 'Show done across this hive', at: menuForm.at || { x: 0, y: 0 }, arranging,
        confirm: { text: menuForm.confirm.text, action: 'Move and show' }, onConfirm: confirmHiveReveal, onClose: closeMenu, onDismiss: dismissMenu,
      }) : null,
      layout.order.length ? null : h('div', { class: 'hive-stage-empty' }, h('p', {}, h('strong', {}, 'Waiting for the queen\'s work map.'), ' Once it is active, the queen maps the task\'s existing work into cells and links its sessions. Existing sessions are not turned into cells automatically.')),
    ],
  });
  if (hidden.size && Object.keys(layout.automatic).length && snapshotComplete && !cell.snapshot && cell.enabled && !arranging && !previewing) {
    const plan = planHide({ layout, kids, saved, hidden });
    const attempt = JSON.stringify([cell.id, base, plan.positions]);
    if (plan.ok && !plan.same && automaticPlacements.get(ui) !== attempt) globalThis.requestAnimationFrame?.(() => {
      if (!map.el.isConnected || ctx.busy('hive-bead-move') || automaticPlacements.get(ui) === attempt) return;
      automaticPlacements.set(ui, attempt);
      save(plan);
    });
  }
  bindMapSearch({ ctx, cell, map, ids: searchIds, hidden: searchHidden, heads: [...heads] });
  const updateRelated = () => {
    related?.refresh?.();
    drawRelated();
    const labels = new Map(items.map(it => [it.id, (it.ariaLabel || '').replace(/; Related to conversation$/, '')]));
    for (const tile of map.el.querySelectorAll('[data-tile-id]')) {
      const on = Boolean(related?.ids.has(tile.dataset.tileId));
      tile.classList.toggle('is-conversation-related', on);
      tile.setAttribute('aria-label', `${labels.get(tile.dataset.tileId) || ''}${on ? '; Related to conversation' : ''}`);
    }
  };
  const connectRelated = next => {
    related = next;
    if (related) related.el.hiveSelectMessage = updateRelated;
    updateRelated();
  };
  map.el.hiveConnectRelated = connectRelated;
  connectRelated(related);
  if (ctx.beadReference) Object.assign(ctx.beadReference, { highlight: map.highlightReference, reveal: map.el.hiveRevealTile });
  return h('section', { class: 'hive-stage', 'aria-label': 'Work map' }, map.el);
}

// Two levels: the overview shows only the task cells; opening one shows only
// that cell's beads.
const hiveViews = new WeakMap();
const automaticPlacements = new WeakMap();

export function renderHive(ctx) {
  const { hive, ui, graph } = ctx;
  const allCells = overviewCells(graph, hive);
  const retiredCount = allCells.filter((c) => c.retired && !c.occupiedCount).length;
  const showRetired = ui.showRetired?.() === true;
  const cells = showRetired ? allCells : allCells.filter((c) => !c.retired || c.occupiedCount > 0);
  const focusedId = ui.cellId();
  if (focusedId) disposeHivePopover(ui);
  const cell = focusedId ? hive.cells[focusedId] : null;
  if (focusedId || cells.length === 0 || !ui.globalInboxOpen()) ui.cancelGlobalInboxSearch?.();
  if (focusedId && !cell && ui.pendingCell() === focusedId) {
    return {
      top: h('div', { class: 'hive-cellview' },
        h('header', { class: 'hive-cellhead' }, h('div', { class: 'hive-cellhead-top' },
          h('button', { type: 'button', class: 'hive-back', onclick: () => ui.closeCell(), 'aria-label': 'Back to all hives' }, h('span', { class: 'hive-back-icon', 'aria-hidden': 'true' }), 'All hives'))),
        noticesEl(ctx),
        h('div', { class: 'hive-stage hive-stage-note', role: 'status' }, h('p', {}, 'Opening the new hive. It appears here as soon as the server reports it; nothing is created again.'))),
      bottom: null,
      inspector: false,
      view: { inspecting: false, panels: false, pane: null },
    };
  }
  if (cell) {
    let cached = hiveViews.get(ui);
    if (!cached || cached.cellId !== cell.id) {
      disposeMap(cached?.map);
      cached = { cellId: cell.id, beadReference: {}, current: {} };
      hiveViews.set(ui, cached);
    }
    cached.current.hive = hive;
    const cellCtx = { ...ctx, beadReference: cached.beadReference, current: cached.current };
    const panels = cellPanels(cellCtx, cell);
    if (!cached.top) cached.top = h('div', { class: 'hive-cellview', onkeydown: panels.onKeyDown });
    const root = cell.rootBeadId ? hive.beads[cell.rootBeadId] : null;
    let body;
    if (panels.inspecting) body = panels.inspectbar;
    else if (!cell.enabled && !cell.retired) body = h('div', { class: 'hive-stage hive-stage-note' }, h('p', {}, 'This hive is off. Its record is kept; turn it on to see its work and to let agents use it.'));
    else if (!root) body = h('div', { class: 'hive-stage hive-stage-note' }, h('p', {}, 'The hive description is not in the store yet. See "To reconcile" above.'));
    else {
      const sig = mapInputs(ctx, cell);
      if (cached.sig !== sig || cached.map?.parentNode !== cached.top || ui.form('wsMenu')) {
        disposeMap(cached.map);
        cached.map = cellMap(cellCtx, cell, panels.related, cached.map?.querySelector('.hive-canvas'));
        cached.sig = mapInputs(ctx, cell);
        cached.related = panels.related;
      } else if (cached.related !== panels.related) {
        cached.map.querySelector('.hive-canvas')?.hiveConnectRelated?.(panels.related);
        cached.related = panels.related;
      }
      cached.map.querySelector('.hive-canvas')?.hiveRefreshSearch?.(ctx);
      body = cached.map;
    }
    const top = syncChildren(cached.top, [panels.header, body, panels.tabs, panels.drawer], ctx.beforeReplace);
    return {
      top,
      bottom: panels.dock,
      inspector: panels.inspecting,
      view: { inspecting: panels.inspecting, inspectable: true, panels: Boolean(panels.dock), pane: ui.pane() },
    };
  }
  const total = cells.reduce((n, c) => n + cellCounts(hive, c).total, 0);
  let cached = hiveViews.get(ui);
  if (!cached || cached.cellId !== null) {
    disposeMap(cached?.map);
    cached = { cellId: null, top: h('div', { class: 'hive-overview' }) };
    hiveViews.set(ui, cached);
  }
  const sig = mapInputs(ctx, null);
  if (cached.sig !== sig) { disposeMap(cached.map); cached.map = overviewMap(ctx, cells, { retiredCount, showRetired }); cached.sig = sig; }
  cached.map.querySelector('.hive-canvas')?.hiveRefreshSearch?.(ctx);
  const top = syncChildren(cached.top, [
    h('div', { class: 'hive-overview-head' },
      h('header', { class: 'hive-overhead' },
        h('span', { class: 'hive-mark', 'aria-hidden': 'true' }),
        h('h2', { class: 'hive-title' }, 'All hives'),
        capacityControl(ctx),
        h('span', { class: 'hive-counts' }, `${cells.length} hive${cells.length === 1 ? '' : 's'}, ${total} cell${total === 1 ? '' : 's'}`),
        cells.length ? h('button', { type: 'button', class: 'hive-quiet-btn', 'aria-pressed': ui.globalInboxOpen() ? 'true' : 'false', onclick: () => ui.setGlobalInboxOpen(!ui.globalInboxOpen()), 'data-focus-key': 'global-inbox-toggle', title: ui.globalInboxOpen() ? 'Hide the inbox across all hives' : 'Show the inbox across all hives' }, 'Inbox') : null,
        h('div', { class: 'hive-head-actions' },
          h('button', { type: 'button', class: 'hive-btn hive-btn-primary', onclick: () => openCellDialog(ui, 'new', 'open-new'), 'data-focus-key': 'open-new', 'aria-haspopup': 'dialog' }, 'New hive'),
          h('button', { type: 'button', class: 'hive-quiet-btn', onclick: () => openCellDialog(ui, 'adopt', 'open-adopt'), 'data-focus-key': 'open-adopt', 'aria-haspopup': 'dialog' }, 'Add existing task'),
          settingsButton(ctx)),
        settingsModal(ctx)),
      noticesEl(ctx),
      attentionEl(ctx)),
    cached.map,
    cellDialog(ctx)], ctx.beforeReplace);
  refreshHivePopover(ui, cells.map(cell => cellTile(ctx, cell)));
  const panelsOpen = cells.length > 0 && ui.globalInboxOpen();
  return {
    top,
    bottom: panelsOpen ? globalInbox(ctx, cells) : null,
    inspector: false,
    view: { overview: true, panels: panelsOpen, pane: null },
  };
}

function disposeMap(map) { map?.querySelector('.hive-canvas')?.hiveDisposeView?.(); }

export function disposeHiveView(ui) {
  disposeHivePopover(ui);
  disposeMap(hiveViews.get(ui)?.map);
  hiveViews.delete(ui);
}

function belongsTo(beads, bead, root) {
  const seen = new Set();
  for (let b = bead; b && !seen.has(b.id); b = beads[b.parentId]) {
    if (b.id === root) return true;
    seen.add(b.id);
  }
  return false;
}
