import { h } from './dom.js';

// Other extensions' dispatch fields, hosted in Hive's own queen launch forms
// through core's api.dispatchFields. Hive re-renders its trees from scratch, so
// each form keeps one mounted host element that every render re-appends; the
// fields keep their state on it until the form closes.
const hosts = new Map();

export function extLaunchFields(api, key, { draft = {}, saved = null, graph = null } = {}) {
  const mount = api?.dispatchFields?.mount;
  if (typeof mount !== 'function') return null;
  const ctx = { mode: 'hive-queen', draft };
  const sig = JSON.stringify(draft);
  let host = hosts.get(key);
  if (!host) {
    const el = h('div', { class: 'hive-ext-launch-fields', dataset: { extLaunch: key } });
    let handle;
    try { handle = mount(el, ctx, { saved: saved && typeof saved === 'object' ? structuredClone(saved) : null }); }
    catch { return null; }
    host = { el, handle, sig: null };
    hosts.set(key, host);
  }
  if (host.sig !== sig) {
    host.sig = sig;
    try { host.handle.update(ctx, graph); } catch { }
  }
  return host.el;
}

export function readExtLaunch(key) {
  const host = hosts.get(key);
  if (!host) return undefined;
  let ext;
  try { ext = host.handle.read()?.ext; } catch { ext = null; }
  const out = {};
  for (const [id, slice] of Object.entries(ext && typeof ext === 'object' ? ext : {})) if (id !== 'hive' && slice !== undefined) out[id] = slice;
  return out;
}

export function validateExtLaunch(key) {
  const host = hosts.get(key);
  if (!host) return null;
  try {
    const message = host.handle.validate();
    return typeof message === 'string' && message.trim() ? message.trim() : null;
  } catch { return null; }
}

export function disposeExtLaunch(key) {
  const host = hosts.get(key);
  if (!host) return;
  hosts.delete(key);
  try { host.handle.unmount(); } catch { }
  host.el.remove?.();
}

export function sweepExtLaunch(isOpen) {
  for (const key of [...hosts.keys()]) if (!isOpen(key)) disposeExtLaunch(key);
}

export function disposeAllExtLaunch() {
  for (const key of [...hosts.keys()]) disposeExtLaunch(key);
}
