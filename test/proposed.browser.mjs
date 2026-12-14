import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';

const page = `<!doctype html><html><head><link rel="stylesheet" href="/public/styles.css"><style>*{transition:none!important}body{margin:0}:root{--bg:#f4f5f7;--surface:#ffffff;--fg:#202631;--fg-muted:#555f70;--border:#c9ced8;--hive-tile:#f2e3b3}</style></head><body><div class="hive-root" id="root" style="width:1280px;height:820px"></div><script type="module">
import client, { createUi } from '/public/client.js';
import { renderHive } from '/public/hive-view.js';
const store = new Map();
client.register({ api: { storage: { get: k => store.get(k), set: (k, v) => store.set(k, v), remove: k => store.delete(k) } }, register() {} });
const base = { launches: [], bindings: [], beadLayout: {}, arrangeAspect: null, workstreamColours: {}, workstreamShades: {}, archived: {}, restoreNotices: [], regionAttachments: {}, detachedWorkstreams: [], threads: [], messages: [], threadsTruncated: false, threadsAfter: null, inbox: { human: { ids: [], count: 0, more: false, after: null }, queen: { ids: [], count: 0, more: false, after: null } }, requests: {}, requestCounts: {} };
const cells = { live: { ...base, id: 'live', taskId: 't1', enabled: true, rootBeadId: 'r1', queenSessionId: 'q', position: { q: 0, r: 0 }, beadCount: 7 } };
const bead = (id, title, status, extra = {}) => ({ id, title, parentId: 'ws', kind: 'work', status, evidence: [], updatedAt: '2026-12-14T10:00:00Z', ...extra });
const beads = {
  r1: { id: 'r1', title: 'Example delivery', kind: 'goal', status: 'in_progress', evidence: [] },
  ws: { id: 'ws', title: 'Platform coverage', parentId: 'r1', kind: 'workstream', status: 'in_progress', evidence: [] },
  p1: bead('p1', 'Second database CI', 'proposed', { proposed: { at: '2026-12-01T09:00:00.000Z', by: 'aw:human' } }),
  p2: bead('p2', 'Browser paths on more platforms', 'proposed', { proposed: { at: '2026-12-02T09:00:00.000Z', by: 'aw:q' } }),
  p3: bead('p3', 'Proxy support', 'proposed', { proposed: { at: '2026-12-03T09:00:00.000Z', by: 'aw:q' } }),
  d1: bead('d1', 'Upgrade the installer after the next release', 'deferred'),
  o1: bead('o1', 'Document the supported databases', 'open'),
  c1: bead('c1', 'First database CI', 'closed', { outcome: 'done' }),
};
const hive = { cells, beads, edges: [], launches: [], operations: [], backend: { state: 'ready', snapshotComplete: true, snapshotBeadIds: Object.keys(beads) }, capacity: { limit: 8, used: 0, claimed: 0, reserved: 0, available: 8 }, metaEpoch: 'e', metaVersion: 1 };
const ui = createUi();
const sent = [];
const draw = () => { const out = renderHive({ ui, hive, graph: { sessions: [], tasks: { tasks: [{ id: 't1', name: 'Example' }] } }, api: {}, notices: [], busy: () => false, send: (m, opts) => { sent.push(m); opts?.onReply?.({ ok: true }); }, notice() {}, bees: { slider: () => document.createElement('div') }, uiVersion: 0 }); const root = document.getElementById('root'); root.replaceChildren(out.top, ...(out.bottom ? [out.bottom] : [])); return root; };
window.t = { ui, draw, sent };
</script></body></html>`;

test('proposed cells render distinctly from deferred with a legend entry and a promote control (isolated Chrome, synthetic store)', { skip: !process.env.HIVE_TEST_CHROME ? 'Set HIVE_TEST_CHROME to a Chrome binary' : !process.env.HIVE_TEST_CDP ? 'Set HIVE_TEST_CDP to an isolated Chrome port' : false }, async (t) => {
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
  const map = await run(`
    t.ui.openCell('live');
    t.ui.setForm('key', {});
    const root = t.draw();
    root.querySelector('.hive-canvas').hiveViewMounted();
    await new Promise(r => setTimeout(r, 300));
    const tile = id => root.querySelector('[data-tile-id="' + id + '"]');
    const rim = id => getComputedStyle(tile(id).querySelector('.hive-hex-rim')).strokeDasharray;
    return {
      proposedClass: tile('p1').getAttribute('class'), proposedMark: Boolean(tile('p1').querySelector('.hive-pm-proposed')), deferredMark: Boolean(tile('d1').querySelector('.hive-pm-deferred')),
      proposedRim: rim('p1'), deferredRim: rim('d1'), aria: tile('p1').getAttribute('aria-label'), tooltip: tile('p1').querySelector('.hive-pm-proposed title')?.textContent, bulb: Boolean(tile('p1').querySelector('.hive-pm-proposed .hive-pm-fill')), legendBulb: Boolean(root.querySelector('[aria-label="Key"] .hive-pm-proposed .hive-pm-fill')),
      legend: root.querySelector('[aria-label="Key"]')?.textContent || '',
    };
  `);
  assert.match(map.proposedClass, /hive-status-proposed/);
  assert.equal(map.proposedMark, true);
  assert.equal(map.deferredMark, true);
  assert.notEqual(map.proposedRim, map.deferredRim);
  assert.match(map.aria, /Proposed: an idea nobody plans to start yet/);
  assert.match(map.tooltip, /^Proposed/);
  assert.equal(map.bulb, true);
  assert.equal(map.legendBulb, true);
  assert.match(map.legend, /proposed: idea, not planned or picked up/);
  await shot('proposed-map-with-key');
  await run(`t.ui.setForm('key', null); const root = t.draw(); root.querySelector('.hive-canvas').hiveViewMounted(); await new Promise(r => setTimeout(r, 300));`);
  await shot('proposed-map');
  const details = await run(`
    t.ui.selectBead('p1');
    t.ui.setForm('key', null);
    const root = t.draw();
    root.dataset.pane = 'details';
    root.style.height = 'auto';
    for (const el of [root.querySelector('.hive-dock'), root.querySelector('.hive-details')]) if (el) el.style.cssText += ';height:auto;max-height:none;flex:none;overflow:visible';
    await new Promise(r => setTimeout(r, 200));
    const panel = root.querySelector('[aria-label="Proposed idea"]');
    const button = panel?.querySelector('button');
    return { text: panel?.textContent || '', label: button?.textContent, pill: root.querySelector('.hive-status-pill')?.textContent, pickup: Boolean(root.querySelector('.hive-pickup')) };
  `);
  assert.match(details.text, /Proposed on 2026-12-01: nobody plans to start it yet/);
  assert.equal(details.label, 'Promote to open');
  assert.equal(details.pill, 'Proposed');
  assert.equal(details.pickup, false);
  await shot('proposed-details', '.hive-details');
  if (process.env.HIVE_SHOT_DIR) {
    const mount = `const root = t.draw(); root.querySelector('.hive-canvas').hiveViewMounted(); await new Promise(r => setTimeout(r, 300));`;
    await run(`document.documentElement.style.cssText = '--bg:#15181e;--surface:#1f232b;--surface-2:#2a2f39;--fg:#e6e9ef;--fg-muted:#a1aaba;--border:#3d4350;--hive-tile:#1f232b;color-scheme:dark'; document.body.style.background = 'var(--bg)'; const el = document.getElementById('root'); el.style.height = '820px'; delete el.dataset.pane; t.ui.selectBead(null); t.ui.setForm('key', {}); ${mount}`);
    await shot('proposed-map-with-key-dark');
    await run(`t.ui.setForm('key', null); ${mount}`);
    await shot('proposed-map-dark');
    await run(`t.ui.selectBead('p1'); const root = t.draw(); root.dataset.pane = 'details'; root.style.height = 'auto'; for (const el of [root.querySelector('.hive-dock'), root.querySelector('.hive-details')]) if (el) el.style.cssText += ';height:auto;max-height:none;flex:none;overflow:visible'; await new Promise(r => setTimeout(r, 200));`);
    await shot('proposed-details-dark', '.hive-details');
  }
  const promoted = await run(`
    document.querySelector('[aria-label="Proposed idea"] button').click();
    return t.sent.find(m => m.type === 'hive-bead-proposed');
  `);
  assert.deepEqual(promoted, { type: 'hive-bead-proposed', cellId: 'live', beadId: 'p1', proposed: false, expectedUpdatedAt: '2026-12-14T10:00:00Z' });
});
