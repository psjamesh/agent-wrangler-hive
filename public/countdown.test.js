import test from 'node:test';
import assert from 'node:assert/strict';
import { countdownText, updateCountdown, createCountdownTicker } from './countdown.js';

const MIN = 60000;

test('formats hours, minutes, then seconds under a minute', () => {
  const at = 1_000_000;
  assert.equal(countdownText(at + 125 * MIN, at).text, '2 h 5 min left');
  assert.equal(countdownText(at + 120 * MIN, at).text, '2 h left');
  assert.equal(countdownText(at + 12 * MIN, at).text, '12 min left');
  assert.equal(countdownText(at + 11 * MIN + 1, at).text, '12 min left');
  assert.equal(countdownText(at + 61000, at).text, '2 min left');
  assert.equal(countdownText(at + 60000, at).text, '1 min left');
  assert.equal(countdownText(at + 59000, at).text, '59 seconds left');
  assert.equal(countdownText(at + 1500, at).text, '2 seconds left');
  assert.equal(countdownText(at + 1, at).text, '1 second left');
  assert.equal(countdownText(at + 1, at).expired, false);
});

test('at and after expiry it reports the expired state', () => {
  assert.deepEqual(countdownText(5000, 5000), { text: 'Expired', expired: true });
  assert.deepEqual(countdownText(5000, 9000), { text: 'Expired', expired: true });
  assert.equal(countdownText(NaN, 0).expired, true);
});

function fakeNode(expiresAt) {
  const classes = new Set();
  let writes = 0, text = '';
  return {
    expiresAt, isConnected: false, classes,
    get writes() { return writes; },
    get textContent() { return text; },
    set textContent(v) { writes++; text = v; },
    classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
  };
}

test('updating writes the text node only when the text changes', () => {
  const el = fakeNode(10 * MIN);
  updateCountdown(el, 0);
  updateCountdown(el, 1000);
  updateCountdown(el, 2000);
  assert.equal(el.textContent, '10 min left');
  assert.equal(el.writes, 1);
  assert.equal(el.classes.has('is-expired'), false);
});

function harness() {
  let clock = 0, scheduled = null, stopped = 0;
  const ticker = createCountdownTicker({ now: () => clock, every: (fn) => { scheduled = fn; return 1; }, stop: () => { scheduled = null; stopped++; } });
  return { ticker, set: (t) => { clock = t; }, run: () => scheduled?.(), get running() { return scheduled !== null; }, get stopped() { return stopped; } };
}

test('the ticker counts down into seconds and switches to expired, then stops', () => {
  const t = harness();
  const el = fakeNode(2 * MIN);
  t.ticker.watch(el);
  el.isConnected = true;
  assert.equal(el.textContent, '2 min left');
  assert.ok(t.running);
  t.set(MIN + 30000); t.run();
  assert.equal(el.textContent, '30 seconds left');
  t.set(2 * MIN - 1000); t.run();
  assert.equal(el.textContent, '1 second left');
  t.set(2 * MIN); t.run();
  assert.equal(el.textContent, 'Expired');
  assert.ok(el.classes.has('is-expired'));
  assert.equal(t.running, false);
  assert.equal(t.ticker.size, 0);
});

test('nodes removed by a rerender are dropped, and an unattached node gets a grace period', () => {
  const t = harness();
  const a = fakeNode(10 * MIN), b = fakeNode(10 * MIN);
  t.ticker.watch(a); t.ticker.watch(b);
  a.isConnected = true;
  t.set(1000); t.run();
  assert.equal(t.ticker.size, 2);
  a.isConnected = false;
  t.set(2000); t.run();
  assert.equal(t.ticker.size, 1);
  t.set(6000); t.run();
  assert.equal(t.ticker.size, 0);
  assert.equal(t.running, false);
});

test('an already expired request renders expired without starting a timer', () => {
  const t = harness();
  const el = fakeNode(0);
  t.set(5000);
  t.ticker.watch(el);
  assert.equal(el.textContent, 'Expired');
  assert.equal(t.running, false);
});
