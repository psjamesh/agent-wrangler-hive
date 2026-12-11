import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';

const tabs = '<div class="hive-tabs" role="tablist"><button type="button" role="tab" class="hive-tab" aria-selected="true">Conversation</button><button type="button" role="tab" class="hive-tab" aria-selected="false">Details</button></div>';
const dock = '<div class="hive-dock"><section class="hive-panel hive-conversation" data-pane="conversation"><h3>Conversation</h3></section><section class="hive-panel hive-details" data-pane="details"><h3>Details</h3></section></div>';
const settings = '<div class="hive-dialog hive-settings" style="position:static;width:480px"><div class="hive-dialog-head"><h2>Settings</h2></div><div class="hive-tabs" role="tablist"><button type="button" role="tab" class="hive-tab">This hive</button><button type="button" role="tab" class="hive-tab">All hives</button></div><div class="hive-dialog-body"><div class="hive-tabs hive-settings-sections" role="tablist"><button type="button" role="tab" class="hive-tab">General</button></div></div></div>';
const longLabel = 'Worker with a very long session name that wraps the inspector bar onto several lines '.repeat(3);
const page = `<!doctype html><html><head><link rel="stylesheet" href="/public/styles.css"><style>*{transition:none!important;box-sizing:border-box}body{margin:0}:root{--bg:#f4f5f7;--surface-2:#f4f5f7;--surface:#fff;--fg:#202631;--fg-muted:#555f70;--border:#c9ced8}</style></head><body>
<div class="hive-root" id="map" data-view="cell" data-panels="open" data-pane="conversation" style="width:1000px;height:600px"><div class="hive-cellview"><header class="hive-cellhead"><h2>Hive</h2></header><div class="hive-stage"></div>${tabs}</div><div class="hive-divider"></div>${dock}</div>
<div class="hive-root" id="inspect" data-view="cell-inspecting" data-panels="open" data-pane="conversation" style="width:1000px;height:600px"><div class="hive-cellview"><header class="hive-cellhead"><h2>Hive</h2></header><div class="hive-inspectbar"><strong>${longLabel}</strong><button type="button" class="hive-quiet-btn">Back to the map</button></div>${tabs}</div><div class="hive-divider"></div><div class="hive-inspector-slot"><div class="hive-inspector-panel"></div></div>${dock}</div>
<div class="hive-root" id="cellsettings" data-view="cell-inspecting" data-panels="open" style="width:1000px;height:600px"><div class="hive-cellview"><header class="hive-cellhead">${settings}</header></div></div>
</body></html>`;

test('Conversation and Details tabs keep their height beside a wrapped Back to the map bar, without moving Settings tabs (isolated Chrome)', { skip: !process.env.HIVE_TEST_CHROME ? 'Set HIVE_TEST_CHROME to a Chrome binary' : !process.env.HIVE_TEST_CDP ? 'Set HIVE_TEST_CDP to an isolated Chrome port' : false }, async (t) => {
  const port = Number(process.env.HIVE_TEST_CDP);
  assert.ok(Number.isInteger(port) && port > 0 && port !== 7777, 'Set HIVE_TEST_CDP to an explicitly allocated isolated headless Chrome port');
  const server = http.createServer(async (req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(page); return; }
    if (req.url !== '/public/styles.css') { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', 'text/css');
    res.end(await readFile(new URL('../public/styles.css', import.meta.url)));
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
  await call('Page.enable');
  const loaded = new Promise(resolve => socket.addEventListener('message', function onLoad(event) {
    if (JSON.parse(event.data).method !== 'Page.loadEventFired') return;
    socket.removeEventListener('message', onLoad);
    resolve();
  }));
  await call('Emulation.setDeviceMetricsOverride', { width: 1000, height: 1200, deviceScaleFactor: 1, mobile: false });
  await call('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  await loaded;
  const r = await call('Runtime.evaluate', { returnByValue: true, expression: `(() => {
    const measure = id => {
      const root = document.getElementById(id);
      const box = el => el.getBoundingClientRect();
      return { tabs: [...root.querySelectorAll('.hive-tab')].map(el => box(el).height), bar: root.querySelector('.hive-inspectbar') && box(root.querySelector('.hive-inspectbar')).height, gap: box(root.querySelector('.hive-dock')).top - box(root.querySelector('.hive-tabs')).bottom };
    };
    const dialogTabs = id => [...document.querySelectorAll('#' + id + ' .hive-settings .hive-tabs')].map(el => { const p = el.parentElement, d = p.getBoundingClientRect(), b = el.getBoundingClientRect(), cs = getComputedStyle(p); return { left: b.left - d.left - parseFloat(cs.borderLeftWidth) - parseFloat(cs.paddingLeft), right: d.right - b.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight) }; });
    return { map: measure('map'), inspect: measure('inspect'), settings: dialogTabs('cellsettings') };
  })()` });
  const { map, inspect, settings } = r.result.value;
  if (process.env.HIVE_SHOT_DIR) {
    const { data } = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(`${process.env.HIVE_SHOT_DIR}/pane-tabs-layout.png`, Buffer.from(data, 'base64'));
  }
  assert.ok(inspect.bar > map.tabs[0] * 1.5, `the inspector bar must wrap for this check: ${JSON.stringify(inspect)}`);
  assert.ok(map.tabs[0] > 0 && map.tabs[0] < 40, JSON.stringify(map));
  for (const height of inspect.tabs) assert.equal(height, map.tabs[0], JSON.stringify({ map, inspect }));
  assert.equal(inspect.gap, map.gap, 'tabs sit directly above the rail in both views');
  assert.equal(settings.length, 2);
  for (const row of settings) assert.ok(Math.abs(row.left) < 1 && Math.abs(row.right) < 1, `Settings tab rows span the dialog width: ${JSON.stringify(settings)}`);
});
