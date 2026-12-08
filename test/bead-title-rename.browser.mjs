import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';

const page = `<!doctype html><html><head><link rel="stylesheet" href="/public/styles.css"><style>*{transition:none!important;box-sizing:border-box}body{margin:0}</style></head><body class="light"><div class="hive-root" id="root" style="width:100vw;height:100vh"></div><script type="module">
import client from '/public/client.js';
const q = new URLSearchParams(location.search);
const store = new Map([['cell', JSON.stringify('alpha')], ['pane', JSON.stringify(q.get('pane') || 'conversation')], ...(q.get('bead') ? [['bead:alpha', JSON.stringify(q.get('bead'))]] : [])]);
let view, receive;
const cell = {id:'alpha', taskId:'task', rootBeadId:'root', enabled:true, queenSessionId:'queen', threads:[], messages:[], requests:{}, requestCounts:{human:0,queen:0}, inbox:{human:{ids:[],count:0,rev:1},queen:{ids:[],count:0}}, launches:[],bindings:[],beadLayout:{},workstreamColours:{},workstreamShades:{},archived:{},restoreNotices:[],regionAttachments:{},detachedWorkstreams:[]};
const beads = {
  root:{id:'root',title:'Demo',kind:'goal',status:'open',evidence:[]},
  ws:{id:'ws',parentId:'root',title:'Delivery cluster',kind:'workstream',status:'open',evidence:[]},
  item:{id:'item',parentId:'ws',title:'Open item',kind:'work',status:'open',evidence:[]},
  done:{id:'done',parentId:'ws',title:'Closed item',kind:'work',status:'closed',outcome:'done',evidence:[]},
};
const hive = {cells:{alpha:cell},beads,edges:[],launches:[],operations:[],metaEpoch:'e',metaVersion:1,backend:{state:'ready',snapshotComplete:true,snapshotBeadIds:Object.keys(beads)}};
const graph = {hive,sessions:[{sessionId:'queen',name:'Demo queen'}],tasks:{tasks:[{id:'task',name:'Demo'}]}};
const frames = [];
function send(frame) {
  frames.push(frame);
  let reply;
  if (frame.type==='hive-bead-detail') reply={bead:beads[frame.beadId]};
  if (frame.type==='hive-bead-rename') { beads[frame.beadId].title=frame.title; reply={beadId:frame.beadId,title:frame.title}; }
  if (reply) setTimeout(()=>{receive({op:frame.type,requestId:frame.requestId,ok:true,...reply});hive.metaVersion++;view.update(root,null,{...graph});},20);
}
client.register({onMessage(fn){receive=fn},api:{state:()=>graph,act:(type,args)=>{send({type,...args});return new Promise(()=>{})},storage:{get:k=>store.get(k),set:(k,v)=>store.set(k,v),remove:k=>store.delete(k)}},register(kind,v){view=v}});
const root=document.getElementById('root');
window.t={cell,beads,frames,redraw:()=>{hive.metaVersion++;view.update(root,null,{...graph})}};
view.mount(root,null);view.update(root,null,graph);
</script></body></html>`;

test('cluster and cell titles rename from the details title and the map menu (isolated Chrome, synthetic store)', { skip: !process.env.HIVE_TEST_CHROME || !process.env.HIVE_TEST_CDP ? 'CI-only isolated Chrome' : false }, async t => {
  const port = Number(process.env.HIVE_TEST_CDP);
  assert.ok(port > 0 && port !== 7777);
  const server = http.createServer(async (req, res) => {
    if (req.url.split('?')[0] === '/') { res.setHeader('Content-Type', 'text/html'); res.end(page); return; }
    if (!/^\/public\/[\w.-]+$/.test(req.url)) { res.writeHead(404).end(); return; }
    try { res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(await readFile(new URL(`..${req.url}`, import.meta.url))); }
    catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  t.after(() => fetch(`http://127.0.0.1:${port}/json/close/${target.id}`));
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
  t.after(() => socket.close());
  let seq = 0;
  const pending = new Map();
  socket.addEventListener('message', event => { const m = JSON.parse(event.data), p = pending.get(m.id); if (!p) return; pending.delete(m.id); if (m.error) p.reject(m.error); else p.resolve(m.result); });
  const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
  const run = async expression => { const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); assert.equal(r.exceptionDetails, undefined, JSON.stringify(r.exceptionDetails)); return r.result.value; };
  const settle = () => run('new Promise(r=>setTimeout(r,150))');
  const shot = async name => {
    const dir = process.env.HIVE_SCREENSHOT_DIR;
    if (!dir) return;
    const { data } = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(`${dir}/${name}.png`, Buffer.from(data, 'base64'));
  };
  const centre = selector => run(`(()=>{const b=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};})()`);
  const click = async p => {
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...p });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...p });
  };
  const keys = { Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, Escape: { code: 'Escape', windowsVirtualKeyCode: 27 } };
  const press = async key => {
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key, ...keys[key] });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key, ...keys[key] });
  };
  await call('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false });
  await call('Page.enable');
  const boot = async (query = '') => {
    const loaded = new Promise(resolve => socket.addEventListener('message', function onLoad(event) {
      if (JSON.parse(event.data).method !== 'Page.loadEventFired') return;
      socket.removeEventListener('message', onLoad); resolve();
    }));
    await call('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/${query}` });
    await loaded;
    await run(`(async()=>{for(let i=0;i<100&&!(window.t&&document.querySelector('[data-tile-id="ws"]'));i++)await new Promise(r=>setTimeout(r,25));if(!document.querySelector('[data-tile-id="ws"]'))throw Error('map did not load');})()`);
    await settle();
  };
  const openMenu = id => run(`(()=>{const tile=document.querySelector('[data-tile-id="${id}"]');if(!tile)return false;tile.focus();tile.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true}));return true;})()`);
  const focused = () => run(`document.activeElement?.dataset.focusKey||null`);

  await t.test('map menu Rename opens the details title as a focused input and saves', async () => {
    await boot();
    assert.equal(await openMenu('ws'), true);
    await settle();
    assert.equal(await run(`document.querySelector('[data-focus-key="wsmenu:rename"]')?.textContent`), 'Rename…');
    await shot('menu-rename');
    await click(await centre('[data-focus-key="wsmenu:rename"]'));
    await settle();
    assert.equal(await run(`!!document.querySelector('[data-focus-key="wsmenu:rename"]')`), false, 'menu closes');
    assert.equal(await focused(), 'bead-rename:ws');
    assert.equal(await run(`document.activeElement.value`), 'Delivery cluster');
    await shot('rename-open');
    await run(`document.activeElement.select()`);
    await call('Input.insertText', { text: 'Renamed cluster' });
    await press('Enter');
    await run('new Promise(r=>setTimeout(r,250))');
    assert.deepEqual(await run(`t.frames.filter(f=>f.type==='hive-bead-rename').map(f=>[f.beadId,f.title])`), [['ws', 'Renamed cluster']]);
    assert.equal(await run(`document.querySelector('.hive-details-head .hive-title-btn')?.textContent`), 'Renamed cluster');
    assert.equal(await focused(), 'bead-rename-open:ws', 'focus returns to the title');
  });

  await t.test('details title shows the rename affordance; Enter opens, Escape cancels', async () => {
    await boot('?pane=details&bead=ws');
    const title = await centre('.hive-details-head .hive-title-btn');
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...title });
    await run('new Promise(r=>setTimeout(r,200))');
    assert.deepEqual(await run(`(()=>{const b=document.querySelector('.hive-details-head .hive-title-btn');return {tag:b.tagName,cursor:getComputedStyle(b).cursor,pencil:getComputedStyle(b,'::after').content,shown:Number(getComputedStyle(b,'::after').opacity)>0.95};})()`), { tag: 'BUTTON', cursor: 'text', pencil: '"✎"', shown: true });
    await shot('title-hover');
    await run(`document.querySelector('.hive-details-head .hive-title-btn').focus()`);
    await press('Enter');
    await settle();
    assert.equal(await focused(), 'bead-rename:ws');
    await press('Escape');
    await settle();
    assert.equal(await focused(), 'bead-rename-open:ws');
    assert.equal(await run(`t.frames.filter(f=>f.type==='hive-bead-rename').length`), 0);
  });

  await t.test('closed items and off hives show a plain title and no menu entry', async () => {
    await boot('?pane=details&bead=done');
    assert.equal(await run(`document.querySelector('.hive-details-head h3')?.textContent`), 'Closed item');
    assert.equal(await run(`!!document.querySelector('.hive-details-head .hive-title-btn')`), false);
    await boot('?pane=details&bead=item');
    assert.equal(await run(`!!document.querySelector('.hive-details-head .hive-title-btn')`), true);
    await run(`(()=>{t.beads.item.status='closed';t.redraw();})()`);
    await settle();
    assert.equal(await run(`!!document.querySelector('.hive-details-head .hive-title-btn')`), false);
    await openMenu('item');
    await settle();
    assert.equal(await run(`!!document.querySelector('[data-focus-key="wsmenu:rename"]')`), false);
    await press('Escape');
    await run(`(()=>{t.beads.item.status='open';t.cell.enabled=false;t.redraw();})()`);
    await settle();
    assert.equal(await run(`!!document.querySelector('.hive-details-head .hive-title-btn')`), false);
  });
});
