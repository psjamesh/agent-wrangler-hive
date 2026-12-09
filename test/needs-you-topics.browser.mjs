import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';

const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/public/styles.css"><style>*{transition:none!important;box-sizing:border-box}body{margin:0}:root{--bg:#f4f5f7;--surface-2:#f4f5f7;--surface:#ffffff;--fg:#202631;--fg-muted:#555f70;--green-fg:#168544;--border:#c9ced8;--hive-tile:#f2e3b3}</style></head><body><div class="hive-root" id="root" style="width:100vw;height:100vh"></div><script type="module">
import client from '/public/client.js';
let view, receive;
const send = frame => {
  if (!['hive-deep-link', 'hive-thread-history'].includes(frame.type)) return;
  const thread = cell.threads.find(t => t.id === frame.threadId);
  const messages = cell.messages.filter(m => m.threadId === frame.threadId);
  queueMicrotask(() => receive({ op: frame.type, requestId: frame.requestId, ok: Boolean(thread), cellId: cell.id, thread, messages, messageId: frame.messageId, more: false }));
};
client.register({ onMessage(fn) { receive = fn; }, api: { state: () => graph, act: (type, args) => { send({ type, ...args }); return new Promise(() => {}); }, storage: { get: k => localStorage.getItem('hive:' + k), set: (k, v) => localStorage.setItem('hive:' + k, v), remove: k => localStorage.removeItem('hive:' + k) } }, register(kind, v) { view = v; } });
const now = Date.now();
const card = (i, threadId) => ({ id: 'm_q' + i, n: i, threadId, at: now - 600000 + i * 1000, author: 'session', sessionId: 'queen', role: 'queen', text: 'Rollout question ' + i + ' of 8', requestId: 'hreq_q' + i });
const many = Array.from({ length: 8 }, (_, i) => card(i + 1, 'rollout'));
const unread = { id: 'm_note', n: 9, threadId: 'rollout', at: now - 300000, author: 'session', sessionId: 'queen', role: 'queen', text: 'One more note on the rollout.', ack: { required: true, rev: 0, state: null } };
const lone = { ...card(9, 'release'), text: 'Approve the release notes?', n: 1 };
const messages = [...many, unread, lone];
const requests = Object.fromEntries([...many, lone].map(m => [m.requestId, { id: m.requestId, audience: 'human', state: 'open', title: m.text, body: m.text, createdAt: m.at, threadId: m.threadId, messageId: m.id, requesterSessionId: 'queen', options: [] }]));
const threads = [
  { id: 'rollout', title: 'Rollout questions', beads: [], count: 9, retained: 9, lastAt: unread.at, windowFrom: 'm_q1', waitingFrom: null, preview: { author: 'session', sessionId: 'queen', text: unread.text } },
  { id: 'release', title: 'Release notes', beads: [], count: 1, retained: 1, lastAt: lone.at, windowFrom: lone.id, waitingFrom: null, preview: { author: 'session', sessionId: 'queen', text: lone.text } },
];
const cell = { id: 'alpha', taskId: 't1', enabled: true, rootBeadId: 'r1', queenSessionId: 'queen', position: { q: 0, r: 0 }, beadCount: 1, launches: [], bindings: [], beadLayout: {}, arrangeAspect: null, workstreamColours: {}, workstreamShades: {}, archived: {}, restoreNotices: [], regionAttachments: {}, detachedWorkstreams: [], threads, messages, threadsTruncated: false, threadsAfter: null, requests, requestCounts: { human: 9, queen: 0 }, inbox: { human: { ids: ['m_note'], count: 1, rev: 1, acknowledgements: { m_note: { rev: 0, waiting: true, threadId: 'rollout' } } }, queen: { ids: [], count: 0 } } };
const beads = { r1: { id: 'r1', title: 'Rollout', kind: 'goal', status: 'in_progress', evidence: [] } };
const hive = { cells: { alpha: cell }, beads, edges: [], launches: [], operations: [], backend: { state: 'ready', snapshotComplete: true, snapshotBeadIds: ['r1'] }, capacity: { limit: 8, used: 0, claimed: 0, reserved: 0, available: 8 }, metaEpoch: 'e', metaVersion: 1 };
const graph = { hive, sessions: [{ sessionId: 'queen', name: 'Rollout queen' }], tasks: { tasks: [{ id: 't1', name: 'Rollout hive' }] } };
const root = document.getElementById('root');
window.t = { root };
view.mount(root, null);
view.update(root, null, graph);
</script></body></html>`;

test('the conversation view shows every open request in a multi-request topic, matching the Needs you count (isolated Chrome, synthetic store)', { skip: !process.env.HIVE_TEST_CHROME ? 'Set HIVE_TEST_CHROME to a Chrome binary' : !process.env.HIVE_TEST_CDP ? 'Set HIVE_TEST_CDP to an isolated Chrome port' : false }, async (t) => {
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
  const target = await (await fetch(`${origin}/json/new?about:blank`, { method: 'PUT' })).json();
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
    const r = await call('Runtime.evaluate', { expression: `(async()=>{const readyDeadline=Date.now()+5000;while(!window.t&&Date.now()<readyDeadline)await new Promise(r=>setTimeout(r,25));${expression}})()`, awaitPromise: true, returnByValue: true });
    assert.equal(r.exceptionDetails, undefined, JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const shot = async name => {
    const dir = process.env.HIVE_SHOT_DIR;
    if (!dir) return;
    const { data } = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(`${dir}/${name}.png`, Buffer.from(data, 'base64'));
  };
  await call('Page.enable');
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  const boot = async () => {
    const loaded = new Promise(resolve => socket.addEventListener('message', function onLoad(event) {
      if (JSON.parse(event.data).method !== 'Page.loadEventFired') return;
      socket.removeEventListener('message', onLoad);
      resolve();
    }));
    await call('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    await loaded;
  };

  await boot();
  await run(`localStorage.clear();`);
  await boot();
  const tile = await run(`
    const deadline = Date.now() + 5000;
    let node;
    while (!(node = document.querySelector('[data-tile-id="alpha"] [data-counter="needs"]')) && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
    return node?.querySelector('text')?.textContent || null;
  `);
  assert.equal(tile, '9', 'the hive tile counts all nine open requests');
  await shot('needs-you-tile');

  await run(`localStorage.setItem('hive:cell', JSON.stringify('alpha'));`);
  await boot();
  const topics = await run(`
    const deadline = Date.now() + 5000;
    while (document.querySelectorAll('.hive-topic-btn').length < 2 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
    return {
      totals: document.querySelector('.hive-inbox-totals')?.textContent || null,
      rows: [...document.querySelectorAll('.hive-topic-btn')].map(row => ({
        title: row.querySelector('.hive-topic-title').textContent,
        badges: [...row.querySelectorAll('.hive-unread')].map(b => ({ text: b.textContent, needs: b.classList.contains('is-human-wait'), label: b.getAttribute('aria-label') })),
      })),
    };
  `);
  assert.match(topics.totals, /^9 needs you/, 'the conversation totals match the tile');
  const rollout = topics.rows.find(r => r.title === 'Rollout questions');
  const release = topics.rows.find(r => r.title === 'Release notes');
  assert.deepEqual(rollout.badges, [
    { text: '1', needs: false, label: '1 unread' },
    { text: '8', needs: true, label: '8 requests waiting for you' },
  ], 'an unread message no longer hides the eight requests in the same topic');
  assert.deepEqual(release.badges, [{ text: '1', needs: true, label: '1 request waiting for you' }]);
  const shown = topics.rows.flatMap(r => r.badges).filter(b => b.needs).reduce((n, b) => n + Number(b.text), 0);
  assert.equal(shown, 9, 'topic badges add up to the Needs you count');
  await shot('needs-you-topics');

  const cards = await run(`
    [...document.querySelectorAll('.hive-topic-btn')].find(b => b.textContent.includes('Rollout questions')).click();
    const deadline = Date.now() + 5000;
    while (document.querySelectorAll('.hive-messages .hive-request').length < 8 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
    return document.querySelectorAll('.hive-messages .hive-request').length;
  `);
  assert.equal(cards, 8, 'opening the topic shows all eight request cards');
  await shot('needs-you-topic-open');
});
