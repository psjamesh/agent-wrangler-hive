import { h } from './dom.js';

const TICK_MS = 1000;
const ATTACH_GRACE_MS = 5000;

export function countdownText(expiresAt, now = Date.now()) {
  const ms = expiresAt - now;
  if (!(ms > 0)) return { text: 'Expired', expired: true };
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return { text: `${seconds} ${seconds === 1 ? 'second' : 'seconds'} left`, expired: false };
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return { text: `${minutes} min left`, expired: false };
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return { text: rest ? `${hours} h ${rest} min left` : `${hours} h left`, expired: false };
}

export function updateCountdown(el, now = Date.now()) {
  const { text, expired } = countdownText(el.expiresAt, now);
  if (el.textContent !== text) el.textContent = text;
  if (expired !== el.expired) {
    el.expired = expired;
    el.classList?.toggle?.('is-expired', expired);
  }
  return expired;
}

export function createCountdownTicker({ now = () => Date.now(), every = (fn, ms) => setInterval(fn, ms), stop = (t) => clearInterval(t) } = {}) {
  const live = new Map();
  let timer = null;
  const tick = () => {
    const at = now();
    for (const [el, entry] of live) {
      if (el.isConnected) entry.seen = true;
      else if (entry.seen || at - entry.since > ATTACH_GRACE_MS) { live.delete(el); continue; }
      else continue;
      if (updateCountdown(el, at)) live.delete(el);
    }
    if (!live.size && timer !== null) { stop(timer); timer = null; }
  };
  const watch = (el) => {
    if (updateCountdown(el, now())) return el;
    live.set(el, { since: now(), seen: false });
    if (timer === null) { timer = every(tick, TICK_MS); timer?.unref?.(); }
    return el;
  };
  return { watch, tick, get size() { return live.size; } };
}

const ticker = createCountdownTicker();

export function countdown(expiresAt, { className = '' } = {}) {
  const el = h('span', { class: `hive-countdown${className ? ` ${className}` : ''}`, role: 'timer' });
  el.expiresAt = expiresAt;
  return ticker.watch(el);
}
