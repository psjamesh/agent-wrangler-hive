import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';

const page = `<!doctype html><html><head><link rel="stylesheet" href="/public/styles.css"><style>*{transition:none!important}body{margin:0}:root{--bg:#f4f5f7;--surface:#ffffff;--fg:#202631;--fg-muted:#555f70;--border:#c9ced8;--hive-tile:#f2e3b3}</style></head><body><div class="hive-root" id="root" style="width:1280px;height:820px"></div><script type="module">
import client, { createUi } from '/public/client.js';
import { renderHive } from '/public/hive-view.js';
import { reorgScope, validatePlan, baseOf } from '/public/reorganise-plan.js';
const store = new Map();
client.register({ api: { storage: { get: k => store.get(k), set: (k, v) => store.set(k, v), remove: k => store.delete(k) } }, register() {} });
const base = { launches: [], bindings: [], beadLayout: {}, arrangeAspect: null, workstreamColours: {}, workstreamShades: {}, archived: {}, restoreNotices: [], regionAttachments: {}, detachedWorkstreams: [], threads: [], messages: [], threadsTruncated: false, threadsAfter: null, inbox: { human: { ids: [], count: 0, more: false, after: null }, queen: { ids: [], count: 0, more: false, after: null } }, requests: {}, requestCounts: {} };
const titles = ['Retry failed card payments', 'Show the order summary before payment', 'Add Apple Pay to checkout', 'Email a receipt after each order', 'Reset a password by email', 'Add two-factor sign-in', 'Fix search results that ignore accents', 'Suggest products as the customer types', 'Run the browser tests on every pull request', 'Cache npm installs in CI'];
const beads = {
  r1: { id: 'r1', title: 'Example delivery', kind: 'goal', status: 'in_progress', evidence: [] },
  ws: { id: 'ws', title: 'Web app backlog', parentId: 'r1', kind: 'workstream', status: 'open', evidence: [] },
};
titles.forEach((title, i) => { beads['c' + i] = { id: 'c' + i, title, parentId: 'ws', kind: 'work', status: 'open', evidence: [], updatedAt: '2026-12-14T10:00:00Z' }; });
const scope = reorgScope(beads, 'ws');
const plan = (summary, groups) => validatePlan(scope, {
  summary,
  clusters: groups.map(({ title, rationale }, i) => ({ key: 'group-' + i, title, rationale, parent: 'ws' })),
  moves: groups.flatMap(({ cells }, i) => cells.map(id => ({ id, to: '~reorg:group-' + i }))),
}).plan;
const A = plan('Group by product area.', [
  { title: 'Checkout and payments', rationale: 'Reviewing, paying for and confirming an order.', cells: ['c0', 'c1', 'c2', 'c3'] },
  { title: 'Accounts and sign-in', rationale: 'Customer identity and recovery.', cells: ['c4', 'c5'] },
  { title: 'Search', rationale: 'Finding products.', cells: ['c6', 'c7'] },
  { title: 'CI and release', rationale: 'Pipeline speed and coverage.', cells: ['c8', 'c9'] },
]);
const B = plan('Group by type of work.', [
  { title: 'Fixes', rationale: 'Things that misbehave today.', cells: ['c0', 'c6'] },
  { title: 'New features', rationale: 'New customer-facing capabilities.', cells: ['c1', 'c2', 'c3', 'c4', 'c5', 'c7'] },
  { title: 'Developer tooling', rationale: 'CI speed and coverage.', cells: ['c8', 'c9'] },
]);
const round = { id: 'round1', state: 'ready', base: baseOf(scope), proposals: { A, B }, request: { id: 'req1', state: 'open', expiresAt: Date.now() + 25 * 60000 } };
const cells = { live: { ...base, id: 'live', taskId: 't1', enabled: true, rootBeadId: 'r1', queenSessionId: 'q', position: { q: 0, r: 0 }, beadCount: 12, reorganise: { ws: { headId: 'ws', rounds: [round] } } } };
const hive = { cells, beads, edges: [], launches: [], operations: [], backend: { state: 'ready', snapshotComplete: true, snapshotBeadIds: Object.keys(beads) }, capacity: { limit: 8, used: 0, claimed: 0, reserved: 0, available: 8 }, metaEpoch: 'e', metaVersion: 1 };
let ui = createUi();
const sent = [];
const draw = () => { const out = renderHive({ ui, hive, graph: { sessions: [], tasks: { tasks: [{ id: 't1', name: 'Example' }] } }, api: {}, notices: [], busy: () => false, send: (m, opts) => { sent.push(m); opts?.onReply?.({ ok: true }); }, notice() {}, bees: { slider: () => document.createElement('div') }, uiVersion: 0 }); const root = document.getElementById('root'); root.replaceChildren(out.top, ...(out.bottom ? [out.bottom] : [])); return root; };
const reload = () => { ui = createUi(); t.ui = ui; };
window.t = { ui, draw, sent, reload };
</script></body></html>`;

test('the reorganise overlay is the switcher and an info toggle; its details open on request and are remembered (isolated Chrome, synthetic store)', { skip: !process.env.HIVE_TEST_CHROME ? 'Set HIVE_TEST_CHROME to a Chrome binary' : !process.env.HIVE_TEST_CDP ? 'Set HIVE_TEST_CDP to an isolated Chrome port' : false }, async (t) => {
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
    const r = await call('Runtime.evaluate', { expression: `(async()=>{const deadline=Date.now()+5000;while(!window.t&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));${expression}})()`, awaitPromise: true, returnByValue: true });
    assert.equal(r.exceptionDetails, undefined, JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const shot = async (name, selector) => {
    const dir = process.env.HIVE_SHOT_DIR;
    if (!dir) return;
    const clip = selector ? await run(`const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: b.left + scrollX, y: b.top + scrollY, width: b.width, height: Math.min(b.height, 900), scale: 1 };`) : undefined;
    const { data } = await call('Page.captureScreenshot', { format: 'png', ...(clip ? { clip, captureBeyondViewport: true } : {}) });
    await writeFile(`${dir}/${name}.png`, Buffer.from(data, 'base64'));
  };
  for (let i = 0; i < 100; i++) {
    const ready = await call('Runtime.evaluate', { expression: 'document.readyState === "complete" && Boolean(window.t)', returnByValue: true }).catch(() => null);
    if (ready?.result?.value) break;
    await new Promise(r => setTimeout(r, 50));
  }
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });
  const mount = `{ const root = t.draw(); root.querySelector('.hive-canvas').hiveViewMounted(); await new Promise(r => setTimeout(r, 300)); }`;
  const measure = `{
    const root = document.getElementById('root');
    const aside = root.querySelector('.hive-reorg');
    const box = el => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, height: b.height, width: b.width }; };
    const info = aside.querySelector('.hive-reorg-info');
    return {
      aside: box(aside), bar: box(aside.querySelector('.hive-reorg-bar')), details: box(aside.querySelector('.hive-reorg-details')),
      buttons: [...aside.querySelector('.hive-reorg-bar').querySelectorAll('button')].map(b => b.textContent),
      expanded: info.getAttribute('aria-expanded'), text: aside.textContent, textareas: aside.querySelectorAll('textarea').length,
      map: box(root.querySelector('.hive-canvas')),
      zoom: box(root.querySelector('.hive-zoom')), search: box([...root.querySelectorAll('.hive-zoom button')].find(b => /Search/.test(b.textContent))),
    };
  }`;
  const closed = await run(`
    t.ui.openCell('live');
    t.ui.setForm('reorg:live', { headId: 'ws', latestId: 'round1', roundId: 'round1', side: 'A' });
    ${mount}
    ${measure}
  `);
  assert.deepEqual(closed.buttons, ['Original', 'Minimal', 'Regroup', 'i', 'Apply']);
  assert.equal(closed.expanded, 'false');
  assert.equal(closed.details, null);
  assert.equal(closed.textareas, 0);
  assert.doesNotMatch(closed.text, /Group by product area|Choose by/);
  assert.ok(closed.search, 'the map has its Search control');
  assert.ok(Math.abs(closed.bar.bottom - closed.search.bottom) <= 1, `the bar sits on the same bottom line as Search (${closed.bar.bottom} vs ${closed.search.bottom})`);
  assert.ok(Math.abs(closed.bar.height - closed.search.height) <= 1, `the bar is as tall as Search (${closed.bar.height} vs ${closed.search.height})`);
  assert.ok(Math.abs((closed.bar.left - closed.map.left) - (closed.map.right - closed.zoom.right)) <= 1, `the bar's left inset mirrors the controls' right inset (${closed.bar.left - closed.map.left} vs ${closed.map.right - closed.zoom.right})`);
  assert.ok(closed.bar.right < closed.zoom.left, 'the bar does not reach the bottom-right controls');
  const look = await run(`
    const bar = document.querySelector('.hive-reorg-bar');
    const css = getComputedStyle(bar);
    const searchButton = [...document.querySelectorAll('.hive-zoom button')].find(b => /Search/.test(b.textContent));
    const sc = getComputedStyle(searchButton);
    const glyph = document.querySelector('.hive-reorg-info-glyph');
    const g = glyph.getBoundingClientRect(), gs = getComputedStyle(glyph);
    const flat = el => { const s = getComputedStyle(el); return { name: el.className || el.textContent, border: s.borderTopStyle === 'none' || s.borderTopColor === 'rgba(0, 0, 0, 0)' ? '0px' : s.borderTopWidth, bg: s.backgroundColor }; };
    const inner = [bar.querySelector('.hive-reorg-switch'), bar.querySelector('.hive-reorg-info'), ...bar.querySelectorAll('.hive-reorg-switch button[aria-pressed="false"]')].map(flat);
    const primary = getComputedStyle(bar.querySelector('.hive-btn-primary'));
    return { border: css.borderTopWidth, style: css.borderTopStyle, radius: css.borderTopLeftRadius, bg: css.backgroundColor, shadow: css.boxShadow, search: { border: sc.borderTopWidth, radius: sc.borderTopLeftRadius, bg: sc.backgroundColor }, inner, primaryBg: primary.backgroundColor, seps: bar.querySelectorAll('.hive-reorg-sep').length, glyph: { width: g.width, height: g.height, border: gs.borderTopWidth, style: gs.borderTopStyle } };
  `);
  assert.equal(look.style, 'solid', 'the controls sit in one box');
  assert.equal(look.border, look.search.border, 'the box has the same border as Search');
  assert.equal(look.radius, look.search.radius, 'the box has the same corners as Search');
  assert.equal(look.bg, look.search.bg, 'the box has the same background as Search');
  assert.equal(look.shadow, 'none', 'the box has no shadow');
  for (const k of look.inner) {
    assert.equal(k.border, '0px', `nothing inside the box has its own border (${k.name})`);
    assert.equal(k.bg, 'rgba(0, 0, 0, 0)', `nothing inside the box but the active tab and Apply is filled (${k.name})`);
  }
  assert.notEqual(look.primaryBg, 'rgba(0, 0, 0, 0)', 'Apply is the filled action');
  assert.equal(look.seps, 2, 'thin dividers separate the tabs, the info toggle and the actions');
  assert.ok(look.glyph.width >= 16 && look.glyph.height >= 16 && look.glyph.style === 'solid' && parseFloat(look.glyph.border) >= 1, `the info toggle draws a visible circle (${JSON.stringify(look.glyph)})`);
  const original = await run(`
    t.ui.setForm('reorg:live', { headId: 'ws', latestId: 'round1', roundId: 'round1', side: 'original' });
    ${mount}
    const buttons = [...document.querySelectorAll('.hive-reorg-bar button')];
    const s = getComputedStyle(buttons.at(-1));
    const out = { buttons: buttons.map(b => b.textContent), bg: s.backgroundColor, border: s.borderTopStyle === 'none' || s.borderTopColor === 'rgba(0, 0, 0, 0)' ? '0px' : s.borderTopWidth };
    t.ui.setForm('reorg:live', { headId: 'ws', latestId: 'round1', roundId: 'round1', side: 'A' });
    ${mount}
    return out;
  `);
  assert.deepEqual(original.buttons, ['Original', 'Minimal', 'Regroup', 'i', 'Cancel'], 'on Original the action is Cancel');
  assert.equal(original.bg, 'rgba(0, 0, 0, 0)', 'Cancel is not filled');
  assert.equal(original.border, '0px', 'Cancel has no border of its own');
  assert.ok(closed.aside.width <= 480, `the collapsed overlay is compact (${closed.aside.width}px)`);
  await shot('reorganise-collapsed');

  const open = await run(`
    document.querySelector('.hive-reorg-info').click();
    ${mount}
    ${measure}
  `);
  assert.equal(open.expanded, 'true');
  assert.ok(open.details, 'the details open');
  assert.match(open.text, /Minimal change: Group by product area\./);
  assert.match(open.text, /adds 4 clusters/);
  assert.match(open.text, /Choose by/);
  assert.equal(open.textareas, 1);
  assert.ok(open.details.bottom <= open.bar.top, 'the details open upwards from the switcher');
  assert.ok(open.details.height <= Math.min(15 * 12.5 + 1, 0.38 * 820 + 1), `the details are height-limited (${open.details.height}px)`);
  assert.ok(open.details.width <= 26 * 12.5 + 1, `the details are narrow (${open.details.width}px)`);
  assert.equal(open.bar.left, closed.bar.left);
  await shot('reorganise-open');

  const clearOf = `{
    const box = el => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right }; };
    const bar = box(document.querySelector('.hive-reorg-bar'));
    const tools = [...document.querySelectorAll('.hive-zoom > *, .hive-map-menu-launcher > *')].filter(el => getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden').map(box);
    const zoom = box(document.querySelector('.hive-zoom'));
    return { bar, tools, zoom };
  }`;
  const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const mid = await run(`document.querySelector('.hive-reorg-info').click(); document.getElementById('root').style.width = '600px'; ${mount} ${clearOf}`);
  assert.ok(mid.tools.length >= 2, 'the mid-width map has its controls');
  for (const tool of mid.tools) assert.equal(overlaps(mid.bar, tool), false, `on a mid-width map the reorganise controls stop short of the map controls (${JSON.stringify(mid.bar)} vs ${JSON.stringify(tool)})`);
  await run(`document.querySelector('.hive-reorg-info').click(); ${mount}`);

  await call('Emulation.setDeviceMetricsOverride', { width: 560, height: 820, deviceScaleFactor: 2, mobile: false });
  const narrow = await run(`document.getElementById('root').style.width = '560px'; ${mount} ${clearOf}`);
  assert.ok(narrow.tools.length >= 2, 'the narrow map has its controls');
  assert.ok(narrow.bar.right <= narrow.zoom.right + 1, `on a narrow map the reorganise controls wrap inside the map (${narrow.bar.right} vs ${narrow.zoom.right})`);
  for (const tool of narrow.tools) assert.equal(overlaps(narrow.bar, tool), false, `on a narrow map the reorganise controls clear the map controls (${JSON.stringify(narrow.bar)} vs ${JSON.stringify(tool)})`);
  assert.ok(narrow.bar.bottom <= narrow.zoom.top, `on a narrow map the reorganise controls sit above the map controls' row (${narrow.bar.bottom} vs ${narrow.zoom.top})`);
  await shot('reorganise-narrow');
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });
  await run(`document.getElementById('root').style.width = '1280px'; ${mount}`);

  const remembered = await run(`t.reload(); ${mount} ${measure}`);
  assert.equal(remembered.expanded, 'true', 'a fresh UI keeps the details open');
  const shut = await run(`document.querySelector('.hive-reorg-info').click(); t.reload(); ${mount} ${measure}`);
  assert.equal(shut.expanded, 'false', 'and keeps them closed once closed');
  assert.equal(shut.details, null);
});
