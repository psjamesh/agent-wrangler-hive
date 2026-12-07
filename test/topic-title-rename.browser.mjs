import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';

const themes = {
  light: '--bg:#eceef1;--surface:#fcfcfb;--surface-2:#e9ebee;--fg:#1b1d21;--fg-subtle:#6b7280;--border:#c9ced8;--shadow:rgba(27,29,33,0.12)',
  dark: '--bg:#0d1117;--surface:#151b23;--surface-2:#1c2128;--fg:#e6edf3;--fg-subtle:#8b949e;--border:#30363d;--shadow:rgba(0,0,0,0.4)',
  'low-alpha': '--bg:rgba(20,24,40,0.35);--surface:rgba(40,48,72,0.1);--surface-2:rgba(60,70,100,0.1);--fg:#f2f4f8;--fg-subtle:#b8c0d0;--border:rgba(255,255,255,0.25);--shadow:rgba(0,0,0,0.4)',
  'panel-bg': '--bg:rgba(20,24,40,0.2);--surface:rgba(40,48,72,0.3);--surface-2:rgba(60,70,100,0.3);--panel-bg:#2a2f45;--fg:#f2f4f8;--fg-subtle:#b8c0d0;--border:rgba(255,255,255,0.25);--shadow:rgba(0,0,0,0.4)',
};

const page = `<!doctype html><html><head><link rel="stylesheet" href="/public/styles.css"><style>*{transition:none!important;box-sizing:border-box}body{margin:0;background:repeating-linear-gradient(45deg,#e33 0 12px,#3c3 12px 24px)}</style></head><body><div class="hive-root" id="root" style="width:100vw;height:100vh"></div><script type="module">
import client from '/public/client.js';
import { openHiveLink, hiveLink } from '/public/deep-links.js';
const store = new Map([['cell', JSON.stringify('alpha')]]);
let view, receive;
const messages = Array.from({length:6}, (_,i) => ({id:'m'+(i+1), n:i+1, at:Date.now()-(7-i)*60000, threadId:'topic', author:'session', sessionId:'queen', text:'Readable message number '+(i+1)+' with enough words to sit under the details panel.', ack:{required:true, rev:0, state:{kind:'read'}}}));
const thread = {id:'topic', title:'Allow thread renames', beads:['root'], beadId:'root', retained:6, count:6, lastAt:Date.now()};
const cell = {id:'alpha', taskId:'task', rootBeadId:'root', enabled:true, queenSessionId:'queen', threads:[thread], messages, requests:{}, requestCounts:{human:0,queen:0}, inbox:{human:{ids:[],count:0,rev:1},queen:{ids:[],count:0}}, launches:[],bindings:[],beadLayout:{},workstreamColours:{},workstreamShades:{},archived:{},restoreNotices:[],regionAttachments:{},detachedWorkstreams:[]};
const hive = {cells:{alpha:cell},beads:{root:{id:'root',title:'Demo',kind:'goal',status:'open',evidence:[]}},edges:[],launches:[],operations:[],metaEpoch:'e',metaVersion:1,backend:{state:'ready',snapshotComplete:true,snapshotBeadIds:['root']}};
const graph = {hive,sessions:[{sessionId:'queen',name:'Demo queen'}],tasks:{tasks:[{id:'task',name:'Demo'}]}};
const frames = [];
function send(frame) {
  frames.push(frame);
  let reply;
  if (frame.type==='hive-deep-link') reply={cellId:'alpha',thread,messageId:frame.messageId,messages,more:false,anchorN:7};
  if (frame.type==='hive-thread-rename') { thread.title=frame.title; reply={title:frame.title}; }
  if (reply) setTimeout(()=>receive({op:frame.type,requestId:frame.requestId,ok:true,...reply}),20);
}
client.register({onMessage(fn){receive=fn},api:{state:()=>graph,act:(type,args)=>{send({type,...args});return new Promise(()=>{})},storage:{get:k=>store.get(k),set:(k,v)=>store.set(k,v),remove:k=>store.delete(k)}},register(kind,v){view=v}});
const root=document.getElementById('root');
window.t={cell,frames,open:()=>openHiveLink(window,hiveLink('alpha','topic')),redraw:()=>{hive.metaVersion++;view.update(root,null,{...graph})}};
view.mount(root,null);view.update(root,null,graph);
</script></body></html>`;

test('topic title starts rename by pointer and keyboard; details panel stays opaque (isolated Chrome, synthetic store)', { skip: !process.env.HIVE_TEST_CHROME || !process.env.HIVE_TEST_CDP ? 'CI-only isolated Chrome' : false }, async t => {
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
  socket.addEventListener('message', event => { const m = JSON.parse(event.data), p = pending.get(m.id); if (!p) return; pending.delete(m.id); if (m.error) p.reject(m.error); else p.resolve(m.result); });
  const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
  const run = async expression => { const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); assert.equal(r.exceptionDetails, undefined, JSON.stringify(r.exceptionDetails)); return r.result.value; };
  const settle = () => run('new Promise(r=>setTimeout(r,120))');
  const shot = async name => {
    const dir = process.env.HIVE_SCREENSHOT_DIR;
    if (!dir) return;
    const { data } = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(`${dir}/${name}.png`, Buffer.from(data, 'base64'));
  };
  const centre = selector => run(`(()=>{const b=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};})()`);
  const hover = p => call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
  const click = async p => {
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...p });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...p });
  };
  const keys = { Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, ' ': { code: 'Space', windowsVirtualKeyCode: 32, text: ' ' }, Escape: { code: 'Escape', windowsVirtualKeyCode: 27 } };
  const press = async key => {
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key, ...keys[key] });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key, ...keys[key] });
  };
  await call('Emulation.setDeviceMetricsOverride', { width: 900, height: 640, deviceScaleFactor: 1, mobile: false });
  await call('Page.enable');
  const boot = async theme => {
    const loaded = new Promise(resolve => socket.addEventListener('message', function onLoad(event) {
      if (JSON.parse(event.data).method !== 'Page.loadEventFired') return;
      socket.removeEventListener('message', onLoad); resolve();
    }));
    await call('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    await loaded;
    await run(`(async()=>{for(let i=0;i<100&&!window.t;i++)await new Promise(r=>setTimeout(r,25));if(!window.t)throw Error('fixture did not load');document.documentElement.style.cssText=${JSON.stringify(themes[theme])};if(${theme === 'light'})document.body.classList.add('light');t.open();for(let i=0;i<100&&!document.querySelector('.hive-thread-head');i++)await new Promise(r=>setTimeout(r,25));})()`);
    await settle();
  };

  await t.test('pointer: hover affordance, click renames without selecting, Enter saves', async () => {
    await boot('light');
    await run(`document.querySelector('.hive-message[data-id="m2"]').scrollIntoView({block:'end'})`);
    await settle();
    await click(await centre('.hive-message[data-id="m2"] .hive-message-head'));
    await settle();
    assert.deepEqual(await run(`(async()=>{t.redraw();await new Promise(r=>setTimeout(r,60));return [...document.querySelectorAll('.hive-message.is-conversation-selected')].map(e=>e.dataset.id);})()`), ['m2']);
    const title = await centre('.hive-topic-name-btn');
    await hover(title);
    await run('new Promise(r=>setTimeout(r,300))');
    assert.deepEqual(await run(`(()=>{const b=document.querySelector('.hive-topic-name-btn');return {tag:b.tagName,cursor:getComputedStyle(b).cursor,pencil:getComputedStyle(b,'::after').content,shown:Number(getComputedStyle(b,'::after').opacity)>0.95};})()`), { tag: 'BUTTON', cursor: 'text', pencil: '"\u270E"', shown: true });
    await shot('title-hover-light');
    await click(title);
    await settle();
    assert.equal(await run(`document.activeElement?.classList.contains('hive-topic-title-input')`), true, 'rename input takes focus');
    assert.deepEqual(await run(`(async()=>{t.redraw();await new Promise(r=>setTimeout(r,60));return [...document.querySelectorAll('.hive-message.is-conversation-selected')].map(e=>e.dataset.id);})()`), ['m2'], 'title click does not reach the header');
    await shot('rename-open-light');
    await run(`(()=>{const i=document.activeElement;i.select();})()`);
    await call('Input.insertText', { text: 'Rename topics by clicking' });
    await press('Enter');
    await run('new Promise(r=>setTimeout(r,200))');
    assert.deepEqual(await run(`t.frames.filter(f=>f.type==='hive-thread-rename').map(f=>f.title)`), ['Rename topics by clicking']);
  });

  await t.test('keyboard: Enter and Space start rename, Escape returns focus', async () => {
    await boot('dark');
    for (const key of ['Enter', ' ']) {
      await run(`document.querySelector('.hive-topic-name-btn').focus()`);
      await press(key);
      await settle();
      assert.equal(await run(`document.activeElement?.classList.contains('hive-topic-title-input')`), true, `${JSON.stringify(key)} opens rename`);
      await press('Escape');
      await settle();
      assert.equal(await run(`document.activeElement?.classList.contains('hive-topic-name-btn')`), true, 'focus returns to the title');
      assert.equal(await run(`!!document.querySelector('.hive-thread-head')`), true, 'Escape leaves the topic open');
    }
  });

  await t.test('disabled hive shows a plain title', async () => {
    await boot('light');
    await run(`t.cell.enabled=false;t.redraw()`);
    await settle();
    assert.deepEqual(await run(`({button:!!document.querySelector('.hive-topic-name-btn'),plain:document.querySelector('.hive-topic-name')?.tagName})`), { button: false, plain: 'SPAN' });
  });

  const pixels = async clip => (await call('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } })).data;
  for (const theme of Object.keys(themes)) await t.test(`details panel is opaque and on top (${theme})`, async () => {
    await boot(theme);
    await click(await centre('.hive-topic-details > summary'));
    await settle();
    const panel = await run(`(()=>{const p=document.querySelector('.hive-topic-details-panel'),b=p.getBoundingClientRect(),s=getComputedStyle(p);const probe=[[b.left+8,b.bottom-8],[b.right-8,b.bottom-8],[b.left+b.width/2,b.top+b.height/2]].map(([x,y])=>p.contains(document.elementFromPoint(x,y)));const base=document.createElement('canvas').getContext('2d');base.fillStyle=s.backgroundColor;base.fillRect(0,0,1,1);return {visible:b.height>0,probe,backingAlpha:base.getImageData(0,0,1,1).data[3],border:s.borderTopStyle,shadow:s.boxShadow!=='none',clip:{x:Math.round(b.left+20),y:Math.round(b.bottom-7),width:Math.round(b.width-40),height:4}};})()`);
    assert.deepEqual({ ...panel, clip: undefined }, { visible: true, probe: [true, true, true], backingAlpha: 255, border: 'solid', shadow: true, clip: undefined });
    await shot(`details-open-${theme}`);
    const before = await pixels(panel.clip);
    await run(`(()=>{document.body.style.background='#00f';for(const m of document.querySelectorAll('.hive-message'))m.style.cssText='background:#ff0;color:#f0f';})()`);
    await settle();
    const after = await pixels(panel.clip);
    const differing = await run(`(async()=>{const read=async d=>{const bmp=await createImageBitmap(await (await fetch('data:image/png;base64,'+d)).blob());const c=new OffscreenCanvas(bmp.width,bmp.height).getContext('2d');c.drawImage(bmp,0,0);return c.getImageData(0,0,bmp.width,bmp.height).data;};const a=await read(${JSON.stringify(before)}),b=await read(${JSON.stringify(after)});let n=0;for(let i=0;i<a.length;i++)if(a[i]!==b[i])n++;return n;})()`);
    assert.equal(differing, 0, 'nothing beneath the panel shows through');
  });
});
