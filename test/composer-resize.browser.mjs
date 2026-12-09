import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';

const page = `<!doctype html><html><head><link rel="stylesheet" href="/public/styles.css"><style>*{box-sizing:border-box}body{margin:0}</style></head><body><div class="hive-root" id="root" style="width:100vw;height:100vh"></div><script type="module">
import client from '/public/client.js';
const params = new URLSearchParams(location.search);
if (params.has('reset')) localStorage.removeItem('hive:composer-height');
const store = new Map([['cell', JSON.stringify(params.get('cell') || 'alpha')]]);
let view, receive;
const messages = Array.from({length:4}, (_,i) => ({id:'m'+(i+1), n:i+1, at:i+1, threadId:'topic', author:'session', sessionId:'queen', text:'Message '+(i+1), ack:{required:true, rev:0, state:{kind:'read'}}}));
const thread = {id:'topic', title:'A topic', beads:[], retained:4, count:4, lastAt:4, windowFrom:'m1', waitingFrom:null};
const empty = {human:{ids:[],count:0,rev:1,messages:[]},queen:{ids:[],count:0}};
const base = {taskId:'task', rootBeadId:'root', enabled:true, queenSessionId:'queen', requests:{}, requestCounts:{human:0,queen:0}, inbox:empty, launches:[],bindings:[],beadLayout:{},workstreamColours:{},workstreamShades:{},archived:{},restoreNotices:[],regionAttachments:{},detachedWorkstreams:[]};
const alpha = {...base, id:'alpha', threads:[thread], messages};
const beta = {...base, id:'beta', taskId:'task2', threads:[{...thread, title:'Beta topic'}], messages};
const hive = {cells:{alpha,beta},beads:{root:{id:'root',title:'Demo',kind:'goal',status:'open',evidence:[]}},edges:[],launches:[],operations:[],metaEpoch:'e',metaVersion:1,backend:{state:'ready',snapshotComplete:true,snapshotBeadIds:['root']}};
const graph = {hive,sessions:[{sessionId:'queen',name:'Demo queen'}],tasks:{tasks:[{id:'task',name:'Demo'},{id:'task2',name:'Other'}]}};
function send(frame) {
  let reply;
  if(frame.type==='hive-deep-link') reply={cellId:frame.cellId,thread,messageId:frame.messageId,messages,more:false,anchorN:5};
  if(frame.type==='hive-thread-history') reply={messages,more:false,anchorN:5};
  if(reply) setTimeout(()=>receive({op:frame.type,requestId:frame.requestId,ok:true,...reply}),20);
}
client.register({onMessage(fn){receive=fn},api:{state:()=>graph,act:(type,args)=>{send({type,...args});return new Promise(()=>{})},storage:{get:k=>store.get(k),set:(k,v)=>store.set(k,v),remove:k=>store.delete(k)}},register(kind,v){view=v}});
const root=document.getElementById('root');
const wait = async (find, what) => { for (let i=0;i<200;i++) { const el=find(); if (el) return el; await new Promise(r=>setTimeout(r,25)); } throw Error('missing '+what); };
const box = el => { const r=el.getBoundingClientRect(); return {top:r.top,bottom:r.bottom,height:r.height,mid:(r.top+r.bottom)/2,centre:(r.left+r.right)/2}; };
window.t={
  composer: async topic => {
    if (topic) { const row=await wait(()=>root.querySelector('.hive-topic-btn'),'topic row'); row.click(); }
    const composer = await wait(()=>[...root.querySelectorAll('.hive-composer')].find(c=>topic ? !c.classList.contains('hive-new-topic') : c.classList.contains('hive-new-topic')), topic ? 'topic composer' : 'new-topic composer');
    await new Promise(r=>setTimeout(r,50));
    const input=composer.querySelector('.hive-composer-input'), handle=composer.querySelector('.hive-composer-resize');
    const row=composer.querySelector('.hive-composer-row'), hint=row?.querySelector('.hive-image-hint'), send=row?.querySelector('.hive-btn-primary');
    const panel=composer.closest('.hive-conversation'), pr=panel.getBoundingClientRect(), ps=getComputedStyle(panel);
    const tray=composer.querySelector('.hive-image-tray'), shown=[...composer.children].filter(el=>el.getBoundingClientRect().height>0).map(el=>el.className||el.tagName);
    const gaps={boxToRow:box(row).top-box(input).bottom,rowToComposer:box(composer).bottom-box(row).bottom,rowToPanel:pr.bottom-box(row).bottom,panelPad:parseFloat(ps.paddingBottom)+parseFloat(ps.borderBottomWidth),tray:tray?box(tray).height:0,shown:shown.join(' | ')};
    const ref=document.createElement('textarea'); ref.className='hive-composer-input'; ref.rows=3; ref.style.cssText='height:auto;min-height:0'; composer.append(ref);
    const old=box(ref).height; ref.remove();
    return {topics:[...root.querySelectorAll('.hive-topic-btn')].map(b=>b.textContent).join('|'),valuenow:handle?.getAttribute('aria-valuenow'),input:box(input),handle:handle&&box(handle),label:handle?.getAttribute('aria-label'),role:handle?.getAttribute('role'),before:!!handle&&handle.nextElementSibling===input,
      hint:hint&&box(hint),hintText:hint?.textContent,send:send&&box(send),panelHint:!!composer.querySelector('.hive-image-panel .hive-image-hint'),old,gaps,stored:localStorage.getItem('hive:composer-height')};
  },
  drop: async () => {
    const composer=root.querySelector('.hive-composer'), dt=new DataTransfer();
    dt.items.add(new File(['notes'],'notes.txt',{type:'text/plain'}));
    composer.dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));
    const item=await wait(()=>root.querySelector('.hive-composer .hive-image-tray li'),'attached file');
    return {tray:box(item.parentElement).height,item:item.textContent};
  },
  focusHandle: () => { document.querySelector('.hive-composer-resize').focus(); return document.activeElement?.className; },
};
view.mount(root,null);view.update(root,null,graph);
</script></body></html>`;

test('message composers put the attach hint beside Send, sit tight to the panel bottom, start twice as tall and resize from a top handle shared across hives', { skip: !process.env.HIVE_TEST_CHROME || !process.env.HIVE_TEST_CDP ? 'CI-only isolated Chrome' : false }, async t => {
  const port = Number(process.env.HIVE_TEST_CDP);
  assert.ok(port > 0 && port !== 7777);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/') { res.setHeader('Content-Type', 'text/html'); res.end(page); return; }
    if (!/^\/public\/[\w.-]+$/.test(url.pathname)) { res.writeHead(404).end(); return; }
    try { res.setHeader('Content-Type', url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(await readFile(new URL(`..${url.pathname}`, import.meta.url))); }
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
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await call('Page.enable');
  const boot = async (query = '') => {
    const loaded = new Promise(resolve => socket.addEventListener('message', function onLoad(event) {
      if (JSON.parse(event.data).method !== 'Page.loadEventFired') return;
      socket.removeEventListener('message', onLoad); resolve();
    }));
    await call('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/${query}` });
    await loaded;
    await run(`(async()=>{for(let i=0;i<100&&!window.t;i++)await new Promise(r=>setTimeout(r,25));if(!window.t)throw Error('fixture did not load');})()`);
  };
  const mouse = (type, x, y) => call('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  const key = async (name, code) => {
    await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: name, code: name, windowsVirtualKeyCode: code });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: code });
  };
  const shot = async name => {
    const dir = process.env.HIVE_SCREENSHOT_DIR;
    if (!dir) return;
    const { data } = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(`${dir}/${name}.png`, Buffer.from(data, 'base64'));
  };
  const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) <= 2, `${label}: ${actual} vs ${expected}`);

  await boot('?reset');
  for (const topic of [false, true]) {
    const c = await run(`t.composer(${topic})`);
    if (!topic) assert.match(c.topics, /A topic/, 'the first boot opens hive alpha');
    const which = topic ? 'topic composer' : 'new-topic composer';
    assert.ok(c.hint && c.send, `${which}: attach hint and Send are in the composer row`);
    assert.match(c.hintText, /Attach files or paste \/ drop images or files/);
    assert.equal(c.panelHint, false, `${which}: the hint is no longer on its own line`);
    assert.ok(Math.abs(c.hint.mid - c.send.mid) < c.send.height / 2, `${which}: hint and Send share a row`);
    assert.ok(c.input.height >= 2 * c.old - 1, `${which}: default height ${c.input.height} is at least double the old ${c.old}`);
    assert.equal(c.role, 'separator');
    assert.equal(c.label, 'Resize message box');
    assert.ok(c.before && c.handle.bottom <= c.input.top + 1, `${which}: handle sits on the top edge`);
    assert.equal(c.stored, null);
    const g = c.gaps;
    assert.equal(g.tray, 0, `${which}: an empty attachment tray takes no space (${g.shown})`);
    assert.ok(g.boxToRow <= 8, `${which}: message box to Send row is ${g.boxToRow}px (${g.shown})`);
    assert.ok(g.rowToComposer <= 1, `${which}: nothing sits below the Send row in the composer (${g.rowToComposer}px)`);
    assert.ok(Math.abs(g.rowToPanel - g.panelPad) <= 1 && g.panelPad <= 9, `${which}: Send row to panel edge is ${g.rowToPanel}px, padding ${g.panelPad}px`);
    await shot(topic ? 'topic-composer' : 'new-topic-composer');
  }

  await boot();
  const start = await run('t.composer(false)');
  const x = start.handle.centre, y = start.handle.mid;
  await mouse('mousePressed', x, y);
  await mouse('mouseMoved', x, y - 60);
  await mouse('mouseMoved', x, y - 120);
  await mouse('mouseReleased', x, y - 120);
  const dragged = await run('t.composer(false)');
  near(dragged.input.height, start.input.height + 120, 'dragging up 120px grows the box by 120px');
  near(Number(dragged.stored), dragged.input.height, 'the dragged height is stored');

  assert.equal(await run('t.focusHandle()'), 'hive-composer-resize');
  near(Number((await run('t.composer(false)')).valuenow), dragged.input.height, 'the focused handle reports its height');
  await key('ArrowUp', 38);
  const keyed = await run('t.composer(false)');
  near(keyed.input.height, dragged.input.height + 20, 'ArrowUp grows the box');
  await key('End', 35);
  near((await run('t.composer(false)')).input.height, 480, 'End stops at 60% of the viewport');
  await key('Home', 36);
  near((await run('t.composer(false)')).input.height, 72, 'Home stops at the minimum');
  for (let i = 0; i < 5; i++) await key('ArrowUp', 38);
  const chosen = await run('t.composer(false)');
  near(chosen.input.height, 172, 'arrow keys resize from the minimum');

  near((await run('t.composer(true)')).input.height, 172, 'the topic composer in the same hive uses the size');
  await boot('?cell=beta');
  const other = await run('t.composer(false)');
  assert.match(other.topics, /Beta topic/, 'the reload opens hive beta');
  near(other.input.height, 172, 'another hive uses the size after a reload');
  near((await run('t.composer(true)')).input.height, 172, 'another hive topic composer uses the size');
  assert.equal(await run(`localStorage.getItem('hive:composer-height')`), '172');

  const dropped = await run('t.drop()');
  assert.match(dropped.item, /notes\.txt/);
  assert.ok(dropped.tray > 0, 'an attached file still shows in the tray');
  await shot('composer-with-attachment');
});
