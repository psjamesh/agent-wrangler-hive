export const HIVE_VIEW = '#view=ext:hive:overview';

export function hiveLink(cellId, threadId, messageId, { beadId, pane } = {}) {
  const params = new URLSearchParams();
  if (cellId) params.set('hive', cellId);
  if (threadId) params.set('topic', threadId);
  if (messageId) params.set('message', messageId);
  if (beadId) params.set('bead', beadId);
  if (pane === 'details') params.set('pane', pane);
  return HIVE_VIEW + (params.size ? `&${params}` : '');
}

export function parseHiveLink(hash) {
  if (typeof hash !== 'string' || !hash.startsWith(`${HIVE_VIEW}&`)) return null;
  const p = new URLSearchParams(hash.slice(HIVE_VIEW.length + 1));
  const id = (name) => {
    const value = p.get(name);
    return value && /^[a-zA-Z0-9_-]{1,80}$/.test(value) ? value : null;
  };
  return { cellId: id('hive') || id('cell'), threadId: id('topic'), messageId: id('message'), ...(id('bead') ? { beadId: id('bead') } : {}), ...(p.get('pane') === 'details' ? { pane: 'details' } : {}) };
}

const bridges = new WeakMap();

export function openHiveLink(win, hash) {
  if (win.location.hash === hash && bridges.has(win)) bridges.get(win).reopen();
  else win.location.hash = hash;
}

export function installHiveLinks(win, onTarget, onNavigate = () => {}) {
  let pending = null, repair = null, selection = null;
  let replacing = false;
  let generation = 0, untrackedBlocked = false, unblockTimer = null;
  const navigations = [];
  const remember = () => {
    const hash = win.location.hash;
    const internal = replacing && repair && hash === HIVE_VIEW;
    if (!internal) invalidate();
    navigations.push({ hash, generation, handled: !internal && !parseHiveLink(hash) });
  };
  const clearRepair = () => {
    clearTimeout(repair?.timer);
    repair = null;
  };
  const write = hash => {
    win.history.replaceState(null, '', hash);
  };
  const finish = () => {
    if (pending && !pending.dispatched) {
      pending.dispatched = true;
      onTarget(pending.target);
    } else if (!pending && selection) write(selection);
  };
  const showView = () => {
    if (repair) return;
    if (win.location.hash === HIVE_VIEW) { finish(); return; }
    const attempt = { oldHash: win.location.hash, generation };
    repair = attempt;
    replacing = true;
    try { win.location.replace(HIVE_VIEW); } finally { replacing = false; }
    attempt.timer = setTimeout(() => {
      if (repair !== attempt || attempt.generation !== generation) return;
      const selected = selection;
      const atOverview = win.location.hash === HIVE_VIEW;
      cancel();
      if (selected && atOverview) { selection = selected; write(selected); }
    }, 100);
    attempt.timer.unref?.();
  };
  const invalidate = (fence = true) => {
    generation++;
    clearRepair();
    clearTimeout(unblockTimer);
    untrackedBlocked = fence;
    const cancelledGeneration = generation;
    unblockTimer = setTimeout(() => {
      if (generation === cancelledGeneration) untrackedBlocked = false;
    }, 0);
    unblockTimer.unref?.();
    pending = null;
    selection = null;
    onNavigate();
  };
  const cancel = (fence = true) => {
    invalidate(fence);
    if (parseHiveLink(win.location.hash)) write(HIVE_VIEW);
  };
  const start = hash => {
    if (pending?.hash !== hash) pending = { hash, target: parseHiveLink(hash), dispatched: false };
    selection = null;
    showView();
  };
  const capture = event => {
    if (!event) {
      const hash = win.location.hash, target = parseHiveLink(hash);
      if (!target) { cancel(false); return; }
      pending = { hash, target, dispatched: false };
      write(HIVE_VIEW);
      finish();
      return;
    }
    let hash = win.location.hash, oldHash = null;
    if (typeof event.newURL === 'string') {
      try {
        hash = new URL(event.newURL).hash;
        oldHash = event.oldURL ? new URL(event.oldURL).hash : null;
      } catch { return; }
    }
    const at = navigations.findIndex(navigation => navigation.hash === hash);
    const navigation = at >= 0 ? navigations.splice(0, at + 1).at(-1) : null;
    if (navigation && navigation.generation !== generation) {
      const latest = navigations.findLast(next => next.generation === generation && parseHiveLink(next.hash));
      if (selection) showView();
      else if (latest && (!win.location.hash || win.location.hash === HIVE_VIEW || parseHiveLink(win.location.hash))) start(latest.hash);
      return;
    }
    if (navigation?.handled) {
      if (selection) showView();
      return;
    }
    if (repair && repair.generation === generation && hash === HIVE_VIEW && oldHash === repair.oldHash) {
      clearRepair();
      if (win.location.hash === HIVE_VIEW) finish();
      else cancel();
      return;
    }
    const current = win.location.hash;
    if (!navigation && untrackedBlocked) {
      if (selection) showView();
      return;
    }
    if (current && current !== HIVE_VIEW && !parseHiveLink(current)) { cancel(); return; }
    if (parseHiveLink(hash)) {
      start(parseHiveLink(current) && !selection ? current : hash);
    } else if (hash === current) cancel();
    else if (selection) showView();
    else if (parseHiveLink(current)) start(current);
  };
  const reopen = event => {
    if (event.defaultPrevented || event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const hash = event.target?.closest?.('a[href]')?.getAttribute('href');
    if (hash !== win.location.hash || !parseHiveLink(hash)) return;
    event.preventDefault();
    bridge.reopen();
  };
  const bridge = {
    cancel,
    reopen() { invalidate(false); capture(); },
    select(hash) { selection = hash; if (!repair) write(hash); },
    isCurrent: () => Boolean(pending?.dispatched && win.location.hash === HIVE_VIEW),
    restore(hash = pending?.hash) {
      if (pending && win.location.hash === HIVE_VIEW) write(hash);
      pending = null;
    },
    dispose() {
      clearRepair();
      clearTimeout(unblockTimer);
      navigations.length = 0;
      win.removeEventListener('click', reopen, true);
      win.removeEventListener('hashchange', capture, true);
      win.removeEventListener('popstate', remember, true);
      if (bridges.get(win) === bridge) bridges.delete(win);
    },
  };
  bridges.set(win, bridge);
  win.addEventListener('click', reopen, true);
  win.addEventListener('popstate', remember, true);
  win.addEventListener('hashchange', capture, true);
  capture();
  return bridge;
}

const reveals = new WeakMap();

const bottomOf = r => r.bottom ?? r.top + (r.height || 0);

// A target with too little below it to reach the top of the view (the last
// message, or one followed only by short ones) is shown with the view at
// the bottom instead, so nothing moves when the reader scrolls.
function fitsBelow(list, item, panes) {
  const last = list.children[list.children.length - 1];
  if (!last) return false;
  const below = bottomOf(last.getBoundingClientRect()) - item.getBoundingClientRect().top;
  return below <= Math.min(...panes.map(el => el.clientHeight || Infinity));
}

export function cancelMessageReveal(root) {
  reveals.get(root)?.dispose();
}

export function revealMessage(root, messageId, onCancel = () => {}) {
  if (!root || root.clientWidth <= 0) return false;
  let reveal = reveals.get(root);
  if (reveal?.messageId !== messageId) {
    reveal?.dispose();
    const revealing = new Set();
    const observed = new Set();
    let disposed = false;
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => reveal.align()) : null;
    const observe = el => {
      if (!resize || observed.has(el)) return;
      observed.add(el);
      resize.observe(el);
    };
    const release = event => {
      if (event.type === 'keydown' && !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return;
      reveal.dispose();
      onCancel();
    };
    const onScroll = event => {
      const pane = event.target;
      if (!pane?.dataset?.scrollKey || Math.abs(pane.scrollTop - (pane.hiveSetTop ?? -2)) <= 1) return;
      reveal.dispose();
      onCancel();
    };
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
    reveal = {
      messageId,
      align() {
        if (disposed || root.clientWidth <= 0) return false;
        const item = [...root.querySelectorAll('.hive-message')].find(el => el.dataset.id === messageId);
        if (!item || item.getBoundingClientRect().width <= 0) return false;
        const panes = [];
        for (let el = item.parentElement; el; el = el.parentElement) {
          if (el.dataset?.scrollKey) panes.push(el);
          if (el === root) break;
        }
        const list = panes[0];
        if (list?.dataset) {
          revealing.add(list);
          list.dataset.hiveRevealing = '';
        }
        if (!panes.length) item.scrollIntoView({ block: 'start', behavior: 'instant' });
        if (list && fitsBelow(list, item, panes)) {
          for (const pane of panes) {
            if (pane === list) pane.scrollTop = pane.scrollHeight;
            else {
              const top = pane.getBoundingClientRect().top + (pane.clientTop || 0);
              pane.scrollTop += Math.min(bottomOf(list.getBoundingClientRect()) - top - pane.clientHeight, item.getBoundingClientRect().top - top);
            }
            pane.hiveSetTop = pane.scrollTop;
            observe(pane);
          }
        } else {
          for (const pane of panes) {
            pane.scrollTop += item.getBoundingClientRect().top - pane.getBoundingClientRect().top - (pane.clientTop || 0);
            pane.hiveSetTop = pane.scrollTop;
            observe(pane);
          }
        }
        if (list) for (const child of list.children) observe(child);
        return true;
      },
      dispose() {
        if (!disposed) {
          disposed = true;
          resize?.disconnect();
          mutation?.disconnect();
          for (const type of events) root.removeEventListener?.(type, release, true);
          root.removeEventListener?.('load', realign, true);
        }
        for (const el of revealing) delete el.dataset.hiveRevealing;
        root.removeEventListener?.('scroll', onScroll, true);
        reveals.delete(root);
      },
    };
    const realign = () => reveal.align();
    const mutation = typeof MutationObserver === 'function' ? new MutationObserver(realign) : null;
    mutation?.observe(root, { childList: true, subtree: true, characterData: true });
    for (const type of events) root.addEventListener?.(type, release, { capture: true, passive: true });
    root.addEventListener?.('load', realign, true);
    root.addEventListener?.('scroll', onScroll, true);
    root.ownerDocument?.fonts?.ready?.then(realign);
    reveals.set(root, reveal);
  }
  return reveal.align();
}

export function syncHiveSelection(win, { cellId, threadId, beadId, pane }) {
  if (!win || (win.location.hash !== HIVE_VIEW && !parseHiveLink(win.location.hash))) return;
  const hash = hiveLink(cellId, cellId ? threadId : null, null, cellId ? { beadId, pane } : {});
  const bridge = bridges.get(win);
  if (bridge) bridge.select(hash);
  else if (win.location.hash !== hash) win.history.replaceState(null, '', hash);
}
