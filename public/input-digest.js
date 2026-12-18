// A fixed-size digest of a value's structure and content, built by walking it
// rather than serialising it, so a memo key costs the same few bytes however
// large a hive's conversation or map grows. Two 32-bit lanes give a 64-bit
// digest; a collision would only keep a view until its next change.

const NULL = 1, UNDEFINED = 2, STRING = 3, NUMBER = 4, TRUE = 5, FALSE = 6, ARRAY = 7, OBJECT = 8, SET = 9, MAP = 10, END = 11, OTHER = 12;

export function digest(value, { skipKey = null } = {}) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  const mix = (n) => {
    a = Math.imul(a ^ n, 2654435761);
    b = Math.imul(b ^ n, 1597334677);
  };
  const text = (s) => {
    mix(s.length);
    for (let i = 0; i < s.length; i += 1) mix(s.charCodeAt(i));
  };
  const walk = (v) => {
    if (v === null) return mix(NULL);
    switch (typeof v) {
      case 'undefined': return mix(UNDEFINED);
      case 'string': mix(STRING); return text(v);
      case 'number': mix(NUMBER); return Number.isInteger(v) && Math.abs(v) < 0x7fffffff ? mix(v) : text(String(v));
      case 'boolean': return mix(v ? TRUE : FALSE);
      case 'object': break;
      default: return mix(OTHER);
    }
    if (Array.isArray(v)) {
      mix(ARRAY); mix(v.length);
      for (const x of v) walk(x);
    } else if (v instanceof Set) {
      mix(SET); mix(v.size);
      for (const x of v) walk(x);
    } else if (v instanceof Map) {
      mix(MAP); mix(v.size);
      for (const [k, x] of v) { walk(k); walk(x); }
    } else {
      mix(OBJECT);
      for (const k in v) {
        if (!Object.hasOwn(v, k) || v[k] === undefined || typeof v[k] === 'function' || skipKey?.(k)) continue;
        text(k);
        walk(v[k]);
      }
    }
    mix(END);
  };
  walk(value);
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}
