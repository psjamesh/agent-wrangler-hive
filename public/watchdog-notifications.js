import { hiveLink } from './deep-links.js';
import { threshold } from './watchdog-settings.js';

const MAX_DELAY = 2 ** 31 - 1;
const TICK_MS = 15000;
const PAUSE_MS = 10000;
const GAP_MS = 120000;

const every = (fn, ms) => { const id = setInterval(fn, ms); id?.unref?.(); return id; };

export function createWatchdogNotifications(api, { read = () => [], write = () => {}, open = href => { globalThis.location.hash = href; }, now = () => Date.now(), monotonic = () => performance.now(), schedule = (fn, ms) => setTimeout(fn, ms), cancel = id => clearTimeout(id), repeat = every, unrepeat = id => clearInterval(id) } = {}) {
  const seen = new Set(read() || []), shown = new Map();
  let timer = null, wall = now(), mono = monotonic(), resumedAt = -Infinity;
  const check = () => {
    const w = now(), m = monotonic(), elapsed = w - wall;
    if (elapsed - (m - mono) > PAUSE_MS || elapsed > TICK_MS + GAP_MS) resumedAt = w;
    wall = w; mono = m;
    return w;
  };
  const ticker = repeat(check, TICK_MS);
  const stop = () => { if (timer !== null) { cancel(timer); timer = null; } };
  const run = hive => {
    const t = check();
    stop();
    if (!hive || hive.metadataError || hive.backend?.snapshotError) return;
    const current = new Map();
    for (const cell of Object.values(hive.cells || {})) {
      if (!cell.enabled || cell.snapshot) continue;
      for (const flag of Object.values(cell.watchdogFlags || {})) {
        if (!['stalled_worker', 'aborted_turn', 'errored_turn'].includes(flag.kind)) continue;
        const episode = JSON.stringify([cell.id, flag.id, flag.episodeAt ?? flag.since]);
        current.set(episode, { cell, flag });
      }
    }
    for (const [episode, token] of shown) if (!current.has(episode)) {
      api.ui?.withdraw?.(token.id);
      shown.delete(episode);
    }
    let wake = Infinity;
    for (const [episode, { cell, flag }] of current) {
      if (seen.has(episode) || !api.ui?.notify) continue;
      const due = Math.max(Number(flag.episodeAt ?? flag.since) || 0, resumedAt) + threshold(cell, 'escalateMinutes') * 60000;
      if (due > t) { wake = Math.min(wake, due); continue; }
      const token = { id: `hive-stalled:${episode}` };
      const actions = [{ id: 'bead', label: 'View cell', primary: true }];
      if (flag.session_link) actions.push({ id: 'session', label: 'Open session' });
      seen.add(episode); shown.set(episode, token);
      write([...seen].slice(-2000));
      try {
        Promise.resolve(api.ui.notify({ id: token.id, title: 'Hive worker stalled', body: `${flag.bead_id}: ${flag.reason}`, actions })).then(action => {
          if (shown.get(episode) !== token || token.consumed) return;
          token.consumed = true;
          if (action === 'bead') open(hiveLink(cell.id, null, null, { beadId: flag.bead_id, pane: 'details' }));
          if (action === 'session' && flag.session_link) open(flag.session_link);
        }).catch(() => {});
      } catch {}
    }
    if (wake < Infinity) timer = schedule(() => { timer = null; run(hive); }, Math.min(MAX_DELAY, Math.max(0, wake - t)));
  };
  run.stop = stop;
  run.dispose = () => { stop(); unrepeat(ticker); };
  return run;
}
