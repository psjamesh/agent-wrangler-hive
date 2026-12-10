import { HiveError } from './ops.js';

// Other extensions' launch settings (their `ext` slices from the dispatch
// fields shown in the queen launch). Hive stores them per hive and passes them
// on unread to every session it launches; it never interprets them.
const EXT_ID = /^[a-z][a-z0-9-]*$/;
const MAX_JSON = 16384;

const plain = (v) => v !== null && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v));

export function cleanSessionExt(value) {
  if (value === undefined) return undefined;
  if (!plain(value)) throw new HiveError('Extension launch settings must be an object keyed by extension id.');
  const out = {};
  for (const [id, slice] of Object.entries(value)) {
    if (id === 'hive') continue;
    if (!EXT_ID.test(id) || id.length > 64) throw new HiveError(`Unknown extension id "${String(id).slice(0, 64)}" in launch settings.`);
    if (slice !== null && !plain(slice)) throw new HiveError(`Launch settings for extension ${id} must be an object or null.`);
    out[id] = slice;
  }
  let json;
  try { json = JSON.stringify(out); } catch { throw new HiveError('Extension launch settings must be plain data.'); }
  if (json.length > MAX_JSON) throw new HiveError('Extension launch settings are too large.');
  return JSON.parse(json);
}

export function launchExt(cell, hive) {
  const stored = plain(cell?.sessionExt) ? structuredClone(cell.sessionExt) : {};
  delete stored.hive;
  return { ...stored, hive };
}
