import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const BEFORE = '3ad64b7ba7b528ad86f550dcde6355d49a28880d';

const page = `<!doctype html><html><head><link rel="stylesheet" href="/public/styles.css"><style>*{box-sizing:border-box}body{margin:0}.hive-message{min-height:110px}</style></head><body><div class="hive-root" id="root" style="width:100vw;height:100vh"></div><script type="module">
import client from '/public/client.js';
import { openHiveLink, hiveLink } from '/public/deep-links.js';
const store = new Map([['cell', JSON.stringify('alpha')]]);
let view, receive;
const messages = Array.from({length:12}, (_,i) => ({id:'m'+(i+1), n:i+1, at:i+1, threadId:'topic', author:'session', sessionId:'queen', text:i===11 ? 'The unread update you came to read.' : 'Earlier message '+(i+1), ack:{required:true, rev:0, state:i===11 ? null : {kind:'read'}}}));
const thread = {id:'topic', title:'Status of the release', beads:[], retained:12, count:12, lastAt:12, windowFrom:'m1', waitingFrom:{id:'m12',n:12,rev:0}};
const cell = {id:'alpha', taskId:'task', rootBeadId:'root', enabled:true, queenSessionId:'queen', threads:[thread], messages, requests:{}, requestCounts:{human:0,queen:0}, inbox:{human:{ids:['m12'],count:1,rev:1,messages:[messages[11]]},queen:{ids:[],count:0}}, launches:[],bindings:[],beadLayout:{},workstreamColours:{},workstreamShades:{},archived:{},restoreNotices:[],regionAttachments:{},detachedWorkstreams:[]};
const hive = {cells:{alpha:cell},beads:{root:{id:'root',title:'Demo',kind:'goal',status:'open',evidence:[]}},edges:[],launches:[],operations:[],metaEpoch:'e',metaVersion:1,backend:{state:'ready',snapshotComplete:true,snapshotBeadIds:['root']}};
const graph = {hive,sessions:[{sessionId:'queen',name:'Demo queen'}],tasks:{tasks:[{id:'task',name:'Demo'}]}};
function send(frame) {
  let reply;
  if(frame.type==='hive-deep-link') reply={cellId:'alpha',thread,messageId:frame.messageId,messages,more:false,anchorN:13};
  if(frame.type==='hive-thread-history') reply={messages:[],more:false,anchorN:1};
  if(reply) setTimeout(()=>receive({op:frame.type,requestId:frame.requestId,ok:true,...reply}),20);
}
client.register({onMessage(fn){receive=fn},api:{state:()=>graph,act:(type,args)=>{send({type,...args});return new Promise(()=>{})},storage:{get:k=>store.get(k),set:(k,v)=>store.set(k,v),remove:k=>store.delete(k)}},register(kind,v){view=v}});
const root=document.getElementById('root');
window.t={open:()=>openHiveLink(window,hiveLink('alpha','topic')),place:()=>{const list=document.querySelector('.hive-messages');const l=list.getBoundingClientRect();const r=[...list.children].find(e=>e.dataset.id==='m12').getBoundingClientRect();return {top:Math.round(r.top-l.top),bottom:Math.round(l.bottom-r.bottom),height:list.scrollHeight,x:Math.round(l.left+l.width/2),y:Math.round(l.top+l.height/2)};}};
view.mount(root,null);view.update(root,null,graph);
</script></body></html>`;

test('jumping to the last unread message leaves it at the bottom and scrolling up does not jump', { skip: !process.env.HIVE_TEST_CHROME || !process.env.HIVE_TEST_CDP ? 'CI-only isolated Chrome' : false }, async t => {
  const port = Number(process.env.HIVE_TEST_CDP);
  assert.ok(port > 0 && port !== 7777);
  const shots = process.env.HIVE_SHOT_DIR;
  const before = new Map(['client.js', 'deep-links.js', 'styles.css'].map(file => [file, execFileSync('git', ['show', `${BEFORE}:public/${file}`], { encoding: 'utf8' })]));
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/') { res.setHeader('Content-Type', 'text/html'); res.end(url.searchParams.has('before') ? page.replaceAll('/public/', '/before/public/') : page); return; }
    const old = url.pathname.startsWith('/before/');
    const file = old ? url.pathname.slice('/before'.length) : url.pathname;
    if (!/^\/public\/[\w.-]+$/.test(file)) { res.writeHead(404).end(); return; }
    try { res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(old && before.has(file.slice(8)) ? before.get(file.slice(8)) : await readFile(new URL(`..${file}`, import.meta.url))); }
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
  const settle = () => run('new Promise(r=>setTimeout(r,600))');
  const shoot = async name => {
    if (!shots) return;
    await mkdir(shots, { recursive: true });
    const { data } = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(shots, `${name}.png`), Buffer.from(data, 'base64'));
  };
  await call('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false });
  await call('Page.enable');
  const scenario = async (label, query) => {
    const loaded = new Promise(resolve => socket.addEventListener('message', function onLoad(event) {
      if (JSON.parse(event.data).method !== 'Page.loadEventFired') return;
      socket.removeEventListener('message', onLoad); resolve();
    }));
    await call('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/${query}` });
    await loaded;
    await run(`(async()=>{for(let i=0;i<100&&!window.t;i++)await new Promise(r=>setTimeout(r,25));if(!window.t)throw Error('fixture did not load');})()`);
    await run('t.open()');
    await settle();
    const jumped = await run('t.place()');
    await shoot(`${label}-1-after-jump`);
    await call('Input.synthesizeScrollGesture', { x: jumped.x, y: jumped.y, yDistance: 100, gestureSourceType: 'mouse', speed: 2000 });
    await settle();
    const scrolled = await run('t.place()');
    await shoot(`${label}-2-after-scrolling-up`);
    t.diagnostic(`${label}: after jump top=${jumped.top} bottom=${jumped.bottom}; after scrolling up 100px top=${scrolled.top} bottom=${scrolled.bottom}`);
    return { jumped, scrolled };
  };
  const old = await scenario('before', '?before');
  assert.ok(old.jumped.top <= 2, 'the previous build aligned the last message at the top');
  assert.ok(old.scrolled.top - old.jumped.top > 150, 'the previous build jumped further than the reader scrolled');
  const fixed = await scenario('after', '');
  assert.ok(Math.abs(fixed.jumped.bottom) <= 2, 'the last message sits at the bottom of the view');
  assert.ok(fixed.jumped.top > 100, 'the last message is not aligned at the top');
  assert.ok(Math.abs(fixed.scrolled.top - fixed.jumped.top - 100) <= 5, 'scrolling up moves the view only as far as the wheel');
  assert.equal(fixed.scrolled.height, fixed.jumped.height, 'the list height does not change when the reader scrolls');
});
