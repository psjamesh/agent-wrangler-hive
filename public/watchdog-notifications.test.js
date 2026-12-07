import test from 'node:test';
import assert from 'node:assert/strict';
import { createWatchdogNotifications } from './watchdog-notifications.js';

for (const kind of ['stalled_worker', 'aborted_turn', 'errored_turn']) {
  test(`${kind} toasts dedupe durably per episode and link to session and bead`, async () => {
    const shown = [], opened = [], withdrawn = [];
    let saved = [], action;
    const api = { ui: { notify: args => { shown.push(args); return new Promise(resolve => { action = resolve; }); }, withdraw: id => withdrawn.push(id) } };
    const options = { read: () => saved, write: value => { saved = value; }, open: href => opened.push(href) };
    const graph = (episodeAt = 1, flagKind = kind) => ({ cells: { cell: { id: 'cell', enabled: true, watchdogFlags: { flag: { id: 'flag', kind: flagKind, episodeAt, reason: 'Worker idle', session_id: 'worker', session_link: '#session=worker', bead_id: 'work' } } } } });
    const notify = createWatchdogNotifications(api, options);
    notify(graph()); notify(graph());
    assert.equal(shown.length, 1);
    action('session'); await Promise.resolve();
    assert.equal(opened[0], '#session=worker');
    createWatchdogNotifications(api, options)(graph());
    assert.equal(shown.length, 1);
    notify({ cells: {} });
    assert.equal(withdrawn.length, 1);
    notify(graph(2));
    assert.equal(shown.length, 2);
    action('bead'); await Promise.resolve();
    assert.match(opened[1], /hive=cell&bead=work/);
    notify(graph(3, 'stale_wait'));
    assert.equal(shown.length, 2);
  });
}

function delayed(settings) {
  const shown = [], withdrawn = [], timers = [];
  let wall = 0, mono = 0;
  const api = { ui: { notify: args => { shown.push(args); return new Promise(() => {}); }, withdraw: id => withdrawn.push(id) } };
  const add = timer => { timers.push(timer); timers.sort((a, b) => a.at - b.at); return timer; };
  const drop = timer => { const i = timers.indexOf(timer); if (i >= 0) timers.splice(i, 1); };
  const create = () => createWatchdogNotifications(api, {
    now: () => wall, monotonic: () => mono,
    schedule: (fn, ms) => add({ fn, at: mono + ms }), cancel: drop,
    repeat: (fn, ms) => add({ fn, at: mono + ms, every: ms }), unrepeat: drop,
  });
  const graph = flags => ({ cells: { cell: { id: 'cell', enabled: true, watchdogSettings: settings, watchdogFlags: flags ? { flag: { id: 'flag', kind: 'stalled_worker', episodeAt: 0, reason: 'Worker idle', bead_id: 'work' } } : {} } } });
  const advance = ms => {
    const end = mono + ms;
    for (let next = timers[0]; next && next.at <= end; next = timers[0]) {
      timers.shift();
      wall += next.at - mono; mono = next.at;
      if (next.every) add({ ...next, at: mono + next.every });
      next.fn();
    }
    wall += end - mono; mono = end;
  };
  const sleep = ms => { wall += ms; };
  const late = ms => { for (const timer of timers) timer.at += ms; };
  return { shown, withdrawn, timers, notify: create(), graph, advance, sleep, late };
}

test('stalled toast is skipped when the flag clears before the escalation window ends', () => {
  const t = delayed();
  t.notify(t.graph(true));
  assert.equal(t.shown.length, 0);
  t.advance(29 * 60000);
  t.notify(t.graph(false));
  t.advance(10 * 60000);
  assert.equal(t.shown.length, 0);
  assert.equal(t.withdrawn.length, 0);
});

test('stalled toast appears when the flag is still open after the configured escalation window', () => {
  const t = delayed({ escalateMinutes: 10 });
  t.notify(t.graph(true));
  t.advance(9 * 60000);
  assert.equal(t.shown.length, 0);
  t.advance(60000);
  assert.equal(t.shown.length, 1);
  assert.equal(t.shown[0].title, 'Hive worker stalled');
  t.notify(t.graph(true));
  assert.equal(t.shown.length, 1);
});

test('a stopped controller never shows a delayed toast from its captured snapshot', () => {
  const t = delayed();
  t.notify(t.graph(true));
  t.notify.stop();
  t.advance(31 * 60000);
  assert.equal(t.shown.length, 0);
  t.notify(t.graph(true));
  assert.equal(t.shown.length, 1);
});

test('a flag opened before a host sleep does not toast on wake until the window passes awake', () => {
  const t = delayed();
  t.notify(t.graph(true));
  t.advance(20 * 60000);
  t.sleep(8 * 3600000);
  t.notify(t.graph(true));
  t.advance(29 * 60000);
  assert.equal(t.shown.length, 0);
  t.advance(60000);
  assert.equal(t.shown.length, 1);
});

test('a wake noticed by the paused ticker also restarts the window', () => {
  const t = delayed();
  t.notify(t.graph(true));
  t.advance(25 * 60000);
  t.sleep(3600000);
  t.advance(15000);
  t.advance(29 * 60000);
  assert.equal(t.shown.length, 0);
  t.advance(60000);
  assert.equal(t.shown.length, 1);
});

test('a short sleep near the deadline restarts the window', () => {
  const t = delayed();
  t.notify(t.graph(true));
  t.advance(29 * 60000);
  t.sleep(2 * 60000);
  t.notify(t.graph(true));
  assert.equal(t.shown.length, 0);
  t.advance(29 * 60000);
  assert.equal(t.shown.length, 0);
  t.advance(60000);
  assert.equal(t.shown.length, 1);
});

test('a sleep while Hive is unmounted still restarts the window on remount', () => {
  const t = delayed();
  t.notify(t.graph(true));
  t.advance(20 * 60000);
  t.notify.stop();
  t.advance(5 * 60000);
  t.sleep(8 * 3600000);
  t.notify(t.graph(true));
  assert.equal(t.shown.length, 0);
  t.advance(30 * 60000);
  assert.equal(t.shown.length, 1);
});

test('a flag that clears after wake within the restarted window never toasts', () => {
  const t = delayed();
  t.notify(t.graph(true));
  t.advance(10 * 60000);
  t.sleep(2 * 3600000);
  t.notify(t.graph(true));
  t.advance(15 * 60000);
  t.notify(t.graph(false));
  t.advance(60 * 60000);
  assert.equal(t.shown.length, 0);
});

test('throttled timers that fire late while awake do not restart the window', () => {
  const t = delayed();
  t.notify(t.graph(true));
  t.notify.stop();
  for (let i = 0; i < 10; i++) { t.late(60000); t.advance(3 * 60000); }
  t.notify(t.graph(true));
  assert.equal(t.shown.length, 1);
});

test('a disposed controller stops its sleep ticker', () => {
  const t = delayed();
  t.notify(t.graph(true));
  assert.equal(t.timers.length, 2);
  t.notify.dispose();
  assert.equal(t.timers.length, 0);
});
