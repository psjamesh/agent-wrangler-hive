import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';

const page = `<!doctype html><html><head><link rel="stylesheet" href="/public/styles.css"></head><body><div class="hive-root" id="root" style="width:1000px;height:700px"></div><script type="module">
import client, { createUi } from '/public/client.js';
import { renderConversation } from '/public/conversation.js';
import { retireDrawer } from '/public/retire-view.js';
import { workstreamDrawer, completeKey } from '/public/workstream-view.js';
import { queenInstructions } from '/public/cell-view.js';
import { openNewRoutine, schedulesView, scheduleCard, newRoutineKey } from '/public/routine-view.js';
import { workerProfileForm } from '/public/worker-profile.js';
const store = new Map();
client.register({ api: { storage: { get: k => store.get(k), set: (k, v) => store.set(k, v), remove: k => store.delete(k) } }, register() {} });
const ui = createUi();
const sent = [], replies = [], notices = [];
const hive = { beads: { ws: { id: 'ws', title: 'Stream', parentId: 'root', status: 'closed' } } };
const ctx = { ui, hive, api: {}, busy: () => false, send: (m, o) => { sent.push(m); replies.push(o.onReply); }, notice: (...a) => notices.push(a) };
const root = document.getElementById('root');
const mount = (node) => { root.replaceChildren(node || ''); return root; };
window.t = { workerProfileForm, renderConversation, openNewRoutine, schedulesView, scheduleCard, newRoutineKey, ui, ctx, sent, replies, notices, mount, retireDrawer, workstreamDrawer, completeKey, queenInstructions };
</script></body></html>`;

test('schedule, retire, reopen, complete-workstream and queen-instructions forms validate, submit, fail and succeed in a real browser (isolated Chrome, synthetic data)', { skip: !process.env.HIVE_TEST_CHROME ? 'Set HIVE_TEST_CHROME to a Chrome binary' : !process.env.HIVE_TEST_CDP ? 'Set HIVE_TEST_CDP to an isolated Chrome port' : false }, async (t) => {
  const port = Number(process.env.HIVE_TEST_CDP);
  assert.ok(Number.isInteger(port) && port > 0 && port !== 7777, 'Set HIVE_TEST_CDP to an explicitly allocated isolated headless Chrome port');
  const server = http.createServer(async (req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(page); return; }
    if (!/^\/public\/[\w.-]+$/.test(req.url)) { res.writeHead(404).end(); return; }
    try {
      res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript');
      res.end(await readFile(new URL(`..${req.url}`, import.meta.url)));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${port}`;
  const target = await (await fetch(`${origin}/json/new?http://127.0.0.1:${server.address().port}/`, { method: 'PUT' })).json();
  t.after(() => fetch(`${origin}/json/close/${target.id}`));
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  t.after(() => socket.close());
  await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (!message.id) return;
    const promise = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) promise.reject(message.error); else promise.resolve(message.result);
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const run = async (expression) => {
    const r = await call('Runtime.evaluate', { expression: `(async()=>{const deadline=Date.now()+20000;while(!window.t&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));${expression}})()`, awaitPromise: true, returnByValue: true });
    assert.equal(r.exceptionDetails, undefined, JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const layouts = await run(`
    await document.fonts.ready;
    const root = document.getElementById('root');
    const results = [];
    for (const width of [320, 900]) for (const count of [0, 1, 30]) {
      root.style.width = width + 'px';
      const cell = { id: 'layout', enabled: true, messages: [], threads: [], inbox: { human: { ids: [], count: 0 }, queen: { ids: [], count: 0 } }, schedules: Array.from({ length: count }, (_, i) => ({
        id: 'schedule-' + i, name: 'Daily check-in ' + i, days: [1], time: '09:00', timeZone: 'UTC', message: 'Review priorities.', enabled: true,
      })) };
      const panel = document.createElement('section');
      panel.className = 'hive-panel hive-conversation';
      panel.style.height = '500px';
      const draw = kind => {
        t.ui.setInboxView(cell.id, kind);
        const out = t.renderConversation({ cell, hive: { ...t.ctx.hive, cells: [cell] }, graph: { sessions: [] }, api: {}, ui: t.ui, ctx: t.ctx });
        const title = document.createElement('h3');
        title.textContent = 'Conversation';
        panel.replaceChildren(title, out.head, out.list, ...(out.composer ? [out.composer] : []));
        t.mount(panel);
        const bar = panel.querySelector('.hive-inbox-filters').getBoundingClientRect();
        return { top: bar.top - panel.getBoundingClientRect().top, height: bar.height };
      };
      const topics = draw(null);
      draw('human');
      const schedules = draw('schedules');
      const view = panel.querySelector('.hive-schedules');
      const filters = panel.querySelector('.hive-inbox-filters').getBoundingClientRect();
      const head = view.querySelector('.hive-schedules-head');
      const first = head.nextElementSibling;
      const bounds = view.getBoundingClientRect();
      const header = head.getBoundingClientRect();
      const content = first.getBoundingClientRect();
      view.scrollTop = view.scrollHeight;
      results.push({ width, count, top: header.top - bounds.top, gap: content.top - header.bottom,
        contained: bounds.bottom <= panel.getBoundingClientRect().bottom,
        topics, schedules, headerTop: header.top - panel.getBoundingClientRect().top, belowFilters: header.top - filters.bottom,
        scrolls: view.scrollTop > 0, panelScroll: panel.scrollTop });
    }
    root.style.width = '1000px';
    t.sent.length = 0; t.replies.length = 0; t.notices.length = 0;
    return results;
  `);
  for (const layout of layouts) {
    assert.ok(Math.abs(layout.top - 12) <= 1, JSON.stringify(layout));
    assert.ok(layout.gap >= 14 && layout.gap < 40, JSON.stringify(layout));
    assert.ok(layout.contained, JSON.stringify(layout));
    assert.ok(layout.headerTop < 150, JSON.stringify(layout));
    assert.ok(layout.belowFilters >= 12 && layout.belowFilters < 35, JSON.stringify(layout));
    assert.ok(layout.schedules.height < 80, JSON.stringify(layout));
    assert.ok(Math.abs(layout.topics.top - layout.schedules.top) <= 1, JSON.stringify(layout));
    assert.ok(layout.schedules.height <= layout.topics.height * 2 + 6, JSON.stringify(layout));
    assert.equal(layout.scrolls, layout.count === 30, JSON.stringify(layout));
    assert.equal(layout.panelScroll, 0, JSON.stringify(layout));
  }
  const profile = await run(`
    const panel = document.createElement('section');
    panel.className = 'hive-panel hive-details';
    panel.style.height = '1600px';
    panel.append(t.workerProfileForm({ ...t.ctx, hive: { agents: [{ id: 'claude', label: 'Claude', available: true, models: [{ value: 'opus' }] }] } }, { id: 'c1' }, { id: 'ws', title: 'Stream' }));
    t.mount(panel);
    const rect = name => [...panel.querySelectorAll('form > label.hive-field')].find(l => l.firstChild.textContent === name).getBoundingClientRect();
    const fields = ['Agent', 'Model', 'Effort', 'Working folder'].map(rect);
    const control = panel.querySelector('form > label.hive-field select').getBoundingClientRect();
    return { heights: fields.map(r => r.height), gaps: fields.slice(1).map((r, i) => r.top - fields[i].bottom), controlBottom: control.bottom, agentBottom: fields[0].bottom };
  `);
  for (const height of profile.heights) assert.ok(height < 80, JSON.stringify(profile));
  for (const gap of profile.gaps) assert.ok(gap >= 0 && gap <= 20, JSON.stringify(profile));
  assert.ok(profile.agentBottom - profile.controlBottom <= 2, JSON.stringify(profile));
  const submit = `document.querySelector('form button[type="submit"]').click();`;
  const retire = await run(`
    const cell = { id: 'c1', enabled: true };
    const key = 'retire:c1';
    t.ui.setForm(key, { mode: 'retire', outcome: 'done', summary: '', override: false, archiveSessions: false, check: { problems: [], sessions: [{ session_id: 's1' }] }, error: null, pending: null });
    t.mount(t.retireDrawer(t.ctx, cell));
    ${submit}
    t.mount(t.retireDrawer(t.ctx, cell));
    const validation = document.querySelector('.hive-dialog-error')?.textContent;
    const sentBefore = t.sent.length;
    const textarea = document.querySelector('textarea');
    textarea.value = 'All done';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    t.mount(t.retireDrawer(t.ctx, cell));
    ${submit}
    t.mount(t.retireDrawer(t.ctx, cell));
    const pendingLabel = document.querySelector('form button[type="submit"]').textContent;
    const pendingDisabled = document.querySelector('form button[type="submit"]').disabled;
    t.replies.at(-1)({ ok: false, error: 'Nope.' });
    t.mount(t.retireDrawer(t.ctx, cell));
    const failure = document.querySelector('.hive-dialog-error')?.textContent;
    const keptSummary = document.querySelector('textarea').value;
    ${submit}
    t.replies.at(-1)({ ok: true, archived: ['s1'] });
    return { validation, sentBefore, msg: t.sent[0], pendingLabel, pendingDisabled, failure, keptSummary, count: t.sent.length, form: t.ui.form(key), notices: t.notices };
  `);
  assert.equal(retire.validation, 'Write a short summary of what the hive achieved, or why it ended.');
  assert.equal(retire.sentBefore, 0);
  assert.deepEqual(retire.msg, { type: 'hive-cell-retire', cellId: 'c1', outcome: 'done', summary: 'All done', override: false, archiveSessions: false, sessionIds: ['s1'] });
  assert.equal(retire.pendingLabel, 'Retiring…');
  assert.equal(retire.pendingDisabled, true);
  assert.equal(retire.failure, 'Nope.');
  assert.equal(retire.keptSummary, 'All done');
  assert.equal(retire.count, 2);
  assert.equal(retire.form, null);
  assert.match(retire.notices[0][0], /retired and 1 session was archived/);

  const reopen = await run(`
    t.sent.length = 0; t.notices.length = 0;
    const cell = { id: 'c1', retired: { outcome: 'done' } };
    const key = 'retire:c1';
    t.ui.setForm(key, { mode: 'reopen', reason: '', error: null, pending: null });
    t.mount(t.retireDrawer(t.ctx, cell));
    ${submit}
    t.mount(t.retireDrawer(t.ctx, cell));
    const validation = document.querySelector('.hive-dialog-error')?.textContent;
    t.ui.patchForm(key, { reason: 'More to do' });
    t.mount(t.retireDrawer(t.ctx, cell));
    ${submit}
    t.mount(t.retireDrawer(t.ctx, cell));
    const pendingLabel = document.querySelector('form button[type="submit"]').textContent;
    t.replies.at(-1)({ ok: false, error: 'Busy.' });
    t.mount(t.retireDrawer(t.ctx, cell));
    const failure = document.querySelector('.hive-dialog-error')?.textContent;
    ${submit}
    t.replies.at(-1)({ ok: true });
    return { validation, msg: t.sent[0], pendingLabel, failure, form: t.ui.form(key) };
  `);
  assert.equal(reopen.validation, 'Say why the hive is being reopened.');
  assert.deepEqual(reopen.msg, { type: 'hive-cell-reopen', cellId: 'c1', reason: 'More to do' });
  assert.equal(reopen.pendingLabel, 'Reopening…');
  assert.equal(reopen.failure, 'Busy.');
  assert.equal(reopen.form, null);

  const complete = await run(`
    t.sent.length = 0; t.notices.length = 0;
    const cell = { id: 'c1', enabled: true, rootBeadId: 'root' };
    const key = t.completeKey('c1');
    t.ui.setForm(key, { headId: 'ws', outcome: 'done', summary: '', archive: true, check: { problems: [] }, error: null, pending: null });
    t.mount(t.workstreamDrawer(t.ctx, cell));
    ${submit}
    t.mount(t.workstreamDrawer(t.ctx, cell));
    const validation = document.querySelector('.hive-dialog-error')?.textContent;
    t.ui.patchForm(key, { summary: 'Shipped' });
    t.mount(t.workstreamDrawer(t.ctx, cell));
    ${submit}
    t.mount(t.workstreamDrawer(t.ctx, cell));
    const pendingLabel = document.querySelector('form button[type="submit"]').textContent;
    t.replies.at(-1)({ ok: false, error: 'Stale.' });
    t.mount(t.workstreamDrawer(t.ctx, cell));
    const failure = document.querySelector('.hive-dialog-error')?.textContent;
    ${submit}
    t.replies.at(-1)({ ok: true, archiveError: 'Could not archive.' });
    return { validation, msg: t.sent[0], pendingLabel, failure, form: t.ui.form(key), notices: t.notices };
  `);
  assert.equal(complete.validation, 'Write a summary of what it achieved, or why it ended.');
  assert.deepEqual(complete.msg, { type: 'hive-ws-complete', cellId: 'c1', headId: 'ws', outcome: 'done', summary: 'Shipped', archive: true });
  assert.equal(complete.pendingLabel, 'Completing…');
  assert.equal(complete.failure, 'Stale.');
  assert.equal(complete.form, null);
  assert.deepEqual(complete.notices, [['Could not archive.', { severity: 'error' }]]);

  const instructions = await run(`
    t.sent.length = 0; t.notices.length = 0;
    const cell = { id: 'c1', queenSessionId: 'q1' };
    const key = 'instructions:c1';
    t.ui.setForm(key, { id: 'e7', text: 'Be brief', error: null, pending: null });
    t.mount(t.queenInstructions(t.ctx, cell));
    const textarea = document.querySelector('textarea');
    textarea.value = 'Be very brief';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    ${submit}
    t.mount(t.queenInstructions(t.ctx, cell));
    const pendingLabel = document.querySelector('form button[type="submit"]').textContent;
    const pendingId = t.ui.form(key).pending;
    t.replies.at(-1)({ ok: false, error: 'Denied.' });
    t.mount(t.queenInstructions(t.ctx, cell));
    const failure = document.querySelector('.hive-dialog-error')?.textContent;
    const kept = document.querySelector('textarea').value;
    ${submit}
    t.replies.at(-1)({ ok: true });
    return { msg: t.sent[0], pendingLabel, pendingId, failure, kept, form: t.ui.form(key) };
  `);
  assert.deepEqual(instructions.msg, { type: 'hive-cell-instructions', cellId: 'c1', instructions: 'Be very brief' });
  assert.equal(instructions.pendingLabel, 'Saving…');
  assert.match(instructions.pendingId, /^e7:[0-9a-z]+$/);
  assert.equal(instructions.failure, 'Denied.');
  assert.equal(instructions.kept, 'Be very brief');
  assert.equal(instructions.form, null);
  const routine = await run(`
    t.sent.length = 0;
    const cell = { id: 'c1', enabled: true };
    t.mount(t.schedulesView(t.ctx, cell));
    [...document.querySelectorAll('button')].find(b => b.textContent === 'New schedule').click();
    const key = t.newRoutineKey(cell.id);
    t.mount(t.schedulesView(t.ctx, cell));
    document.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    t.mount(t.schedulesView(t.ctx, cell));
    const validation = document.querySelector('.hive-dialog-error').textContent;
    const input = (suffix, value) => {
      const el = document.querySelector('[data-focus-key="routine:new:' + suffix + '"]');
      el.value = value; el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    input('name', 'Daily check-in'); input('message', 'Review priorities.'); input('time', '10:15'); input('zone', 'Europe/London');
    t.mount(t.schedulesView(t.ctx, cell));
    ${submit}
    const created = t.sent.at(-1);
    t.replies.at(-1)({ ok: false, error: 'Try again.' });
    t.mount(t.schedulesView(t.ctx, cell));
    const failure = document.querySelector('.hive-dialog-error').textContent;
    ${submit}
    t.replies.at(-1)({ ok: true, schedule_id: 'sched_test' });
    const closed = t.ui.form(key) === null;
    const schedule = { id: 'sched_test', threadId: 'thr_test', ...created.schedule, nextRunAt: Date.now(), lastRunAt: Date.now()-86400000, lastOutcome: 'delivered' };
    cell.schedules = [schedule];
    t.mount(t.scheduleCard(t.ctx, cell, schedule));
    const details = document.body.textContent;
    [...document.querySelectorAll('button')].find(b => b.textContent === 'Edit schedule').click();
    t.mount(t.scheduleCard(t.ctx, cell, schedule));
    const time = document.querySelector('input[type="time"]');
    time.value = '11:30'; time.dispatchEvent(new Event('input', { bubbles: true }));
    ${submit}
    const edited = t.sent.at(-1);
    t.replies.at(-1)({ ok: true, schedule_id: 'sched_test' });
    const actions = [];
    for (const label of ['Pause', 'Resume', 'Run now', 'Delete']) {
      if (label === 'Resume') schedule.enabled = false;
      t.mount(t.schedulesView(t.ctx, cell));
      [...document.querySelectorAll('button')].find(b => b.textContent === label).click();
      actions.push(t.sent.at(-1).action); t.replies.at(-1)({ ok: true });
    }
    let opened = null;
    t.mount(t.schedulesView(t.ctx, cell, record => { opened = record.threadId; }));
    [...document.querySelectorAll('button')].find(b => b.textContent === 'Open topic').click();
    return { validation, failure, created, edited, closed, details, actions, opened };
  `);
  assert.match(routine.validation, /Name/);
  assert.equal(routine.failure, 'Try again.');
  assert.equal(routine.created.action, 'create');
  assert.equal(routine.created.schedule.time, '10:15');
  assert.equal(routine.created.schedule.timeZone, 'Europe/London');
  assert.equal(routine.closed, true);
  assert.match(routine.details, /Next run:/);
  assert.match(routine.details, /Last run:.*delivered/);
  assert.equal(routine.edited.action, 'update');
  assert.equal(routine.edited.schedule.time, '11:30');
  assert.deepEqual(routine.actions, ['pause', 'resume', 'run-now', 'delete']);
  assert.equal(routine.opened, 'thr_test');

});
