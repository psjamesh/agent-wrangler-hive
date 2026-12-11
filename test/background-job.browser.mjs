import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const page = `<!doctype html><html><head><link rel="stylesheet" href="/public/styles.css"><style>
:root{--surface:#fff;--fg:#222;--fg-muted:#666;--border:#bbb;--red:#c33;--green:#2a8a4a;--bar-on:#fff}body{margin:0}.hive-root{width:100vw;height:100vh}
</style></head><body><div class="hive-root" id="root"></div><script type="module">
import client from '/public/client.js';
let view;
const store=new Map();
const cell={id:'cell',taskId:'task',enabled:true,rootBeadId:'root',queenSessionId:'queen',bindings:[],requests:{},pullRequests:[],launches:[],threads:[],messages:[],beadLayout:{},workstreamColours:{},archived:{},restoreNotices:[],inbox:{human:{ids:[],count:0},queen:{ids:[],count:0}}};
const hive={cells:{cell},beads:{root:{id:'root',title:'Demo',kind:'goal',status:'open'},work:{id:'work',parentId:'root',title:'Run the long test suite',kind:'work',status:'in_progress',ownerSessionId:'builder',assignee:'aw:builder'}},edges:[],launches:[],operations:[],metaEpoch:'e',metaVersion:1,backend:{state:'ready',snapshotComplete:true,snapshotBeadIds:['root','work']}};
const builder={sessionId:'builder',name:'Builder',status:'idle',hasBackgroundShell:false};
const graph={hive,sessions:[{sessionId:'queen',name:'Queen',status:'idle'},builder],tasks:{tasks:[{id:'task',name:'Demo hive'}]}};
client.register({api:{state:()=>graph,act:async(type,args)=>({ok:true,data:type==='hive-bead-detail'?{ok:true,bead:{...hive.beads[args.beadId],evidence:[],goal:'Keep the suite running in the background while the worker waits.'}}:{ok:true}}),settings:()=>({beeLevel:0,showBees:false}),storage:{get:k=>store.get(k),set:(k,v)=>store.set(k,v),remove:k=>store.delete(k)}},register(kind,v){if(kind==='view')view=v}});
const root=document.getElementById('root');
window.t={job:(on)=>{builder.hasBackgroundShell=on;hive.metaVersion++;view.update(root,null,{...graph,sessions:graph.sessions.map(s=>({...s}))});}};
view.mount(root,null);t.job(false);
</script></body></html>`;

test('a worker running a background job shows a calm active mark in the cell view', { skip: !process.env.HIVE_TEST_CHROME || !process.env.HIVE_TEST_CDP ? 'CI-only isolated Chrome' : false }, async t => {
  const port = Number(process.env.HIVE_TEST_CDP);
  assert.ok(port > 0 && port !== 7777);
  const server = http.createServer(async (req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(page); return; }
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
  const exceptions = [];
  socket.addEventListener('message', event => { const m = JSON.parse(event.data), p = pending.get(m.id); if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails); if (!p) return; pending.delete(m.id); if (m.error) p.reject(m.error); else p.resolve(m.result); });
  const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
  const run = async expression => { const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); assert.equal(r.exceptionDetails, undefined, JSON.stringify(r.exceptionDetails)); return r.result.value; };
  const shot = async name => {
    if (!process.env.HIVE_SHOT_DIR) return;
    const { data } = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(process.env.HIVE_SHOT_DIR, name), Buffer.from(data, 'base64'));
  };
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await call('Page.enable');
  await call('Runtime.enable');
  const loaded = new Promise(resolve => socket.addEventListener('message', function onLoad(event) { if (JSON.parse(event.data).method !== 'Page.loadEventFired') return; socket.removeEventListener('message', onLoad); resolve(); }));
  await call('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  await loaded;
  await run(`(async()=>{for(let i=0;i<100&&!window.t;i++)await new Promise(r=>setTimeout(r,25));})()`);
  assert.equal(await run(`!!window.t`), true, `Fixture did not load: ${JSON.stringify(exceptions)}`);
  await run(`document.querySelector('[data-tile-id="cell"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`);
  assert.deepEqual(exceptions, [], 'Opening the cell raised an exception');
  await run(`document.querySelector('[data-tile-id="work"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`);
  await run(`[...document.querySelectorAll('button')].find(b=>b.textContent==='Details')?.click()`);
  const settle = () => run(`new Promise(r=>setTimeout(r,1200))`);
  const worker = () => run(`(()=>{const s=[...document.querySelectorAll('.hive-session')].find(n=>n.textContent.includes('Builder'));return s&&{text:s.textContent,dot:getComputedStyle(s.querySelector('.hive-dot-inline')).backgroundColor}})()`);
  const mark = () => run(`(()=>{const m=document.querySelector('[data-tile-id="work"] .hive-pm');if(!m)return null;const bg=m.querySelector('.hive-pm-bg'),glyph=m.querySelector('.hive-pm-glyph');return {cls:m.getAttribute('class'),title:m.querySelector('title')?.textContent,fill:bg&&getComputedStyle(bg).fill,ink:glyph&&getComputedStyle(glyph).stroke,animations:[m,bg,glyph].filter(Boolean).map(n=>getComputedStyle(n).animationName),label:document.querySelector('[data-tile-id="work"]').getAttribute('aria-label')}})()`);
  const idle = await mark();
  assert.equal(idle.cls, 'hive-pm hive-pm-in-progress');
  assert.match(idle.label, /In progress; agent idle/);
  await settle();
  await shot('xqqx-idle-worker.png');

  await run(`t.job(true)`);
  const job = await mark();
  assert.equal(job.cls, 'hive-pm hive-pm-job');
  assert.equal(job.title, 'Running a background job');
  assert.equal(job.fill, 'rgb(42, 138, 74)');
  assert.equal(job.ink, 'rgb(255, 255, 255)');
  assert.deepEqual(job.animations, ['none', 'none', 'none']);
  assert.match(job.label, /Running a background job/);
  assert.match(job.label, /Agent Builder: running a background job/);
  assert.doesNotMatch(job.label, /agent idle/);
  await settle();
  await shot('xqqx-background-job-worker.png');
  const label = await worker();
  assert.match(label?.text || '', /Builder, running a background job/, JSON.stringify(label));
  assert.equal(label.dot, 'rgb(42, 138, 74)');

  await run(`t.job(false)`);
  assert.equal((await mark()).cls, 'hive-pm hive-pm-in-progress');
  assert.deepEqual(exceptions, []);
});
