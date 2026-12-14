import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';

const html = `<!doctype html><html><head><link rel="stylesheet" href="/public/styles.css"><style>*{transition:none!important}.hive-canvas{width:900px;height:600px}</style></head><body><main class="hive-root hive-sub-pattern"></main><script type="module">
import {renderHexMap} from '/public/hex-grid.js';
import {layoutCell,groupRegions} from '/public/cell-layout.js';
import {toPixel,key} from '/public/hex-layout.js';
const beads=[['top','root','workstream',[0,0]],['sub','top','workstream',[2,0]],['a','sub','work',[3,0]],['b','sub','work',[2,1]],['done','sub','work',[3,1]]];
const kids=new Map(),saved={};
for(const [id,parentId,kind,[q,r]] of beads){if(!kids.has(parentId))kids.set(parentId,[]);kids.get(parentId).push({id,parentId,kind,createdAt:''});saved[id]={q,r};}
const layout=layoutCell({kids,rootId:'root',saved});
const outlines=groupRegions(layout,60);
const sub=outlines.find(o=>o.headId==='sub');
const items=Object.entries(layout.positions).map(([id,p])=>({id,...toPixel(p,60),local:p,titleText:id,ariaLabel:id,pattern:layout.halo[id]===layout.halo.sub?sub.pattern:null,patternClass:layout.halo[id]===layout.halo.sub?sub.className:null,classes:'hive-bead hive-status-'+(id==='done'?'closed':'open')+(id==='sub'?' is-head has-ws '+sub.className:'')+(['a','b','done'].includes(id)?' in-sub '+sub.className:'')}));
const map=renderHexMap({viewKey:'regions',size:60,items,outlines,occupied:new Set(Object.values(layout.positions).map(key)),bounds:{x:-100,y:-100,w:500,h:300},ariaLabel:'Fixture',onClick(){},onSelect(){}});
document.querySelector('main').append(map.el);map.el.hiveViewMounted?.();
window.measure=light=>{
 document.body.className=light?'light':'';
 const region=document.querySelector('.hive-region-pattern'),outline=document.querySelector('.hive-group-outline.'+sub.className.split(' ').join('.'));
 const id=region.getAttribute('fill').slice(5,-1),mark=document.getElementById(id).querySelector('.hive-pattern-mark, .hive-pattern-line');
 const world=document.querySelector('.hive-world').getCTM();
 const tiles=['a','b','done'].map(id=>document.querySelector('[data-tile-id="'+id+'"] .hive-hex-pattern path').getCTM());
 const style=getComputedStyle(region);
 const tilePatterns=['a','b','done'].map(id=>getComputedStyle(document.querySelector('[data-tile-id="'+id+'"] .hive-hex-pattern')).display);
 map.el.classList.add('is-searching');const searching=getComputedStyle(region).display;map.el.classList.remove('is-searching');
 return {markColour:getComputedStyle(mark)[mark.classList.contains('hive-pattern-line')?'stroke':'fill'],outlineColour:getComputedStyle(outline).stroke,regionDisplay:style.display,regionOpacity:Number(style.opacity),fillRule:region.getAttribute('fill-rule'),
  worldAligned:tiles.every(m=>['a','b','c','d','e','f'].every(k=>Math.abs(m[k]-world[k])<1e-3)),tilePatterns,searching};
};
</script></body></html>`;

test('sub-cluster patterns fill the region in the group colour, share one phase with tiles and step aside for search and forced colours', { skip: !process.env.HIVE_TEST_CHROME ? 'Set HIVE_TEST_CHROME to a Chrome binary' : !process.env.HIVE_TEST_CDP ? 'Set HIVE_TEST_CDP to an isolated Chrome port' : false }, async t => {
  const port = Number(process.env.HIVE_TEST_CDP);
  assert.ok(Number.isInteger(port) && port > 0 && port !== 7777, 'Set HIVE_TEST_CDP to an explicitly allocated isolated headless Chrome port');
  const server = http.createServer(async (req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(html); return; }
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
  const measure = async light => {
    const result = await call('Runtime.evaluate', { expression: `new Promise((resolve,reject)=>{const deadline=Date.now()+5000;const check=()=>{if(window.measure)resolve(window.measure(${light}));else if(Date.now()>deadline)reject(Error('Fixture did not load'));else setTimeout(check,25)};check()})`, awaitPromise: true, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  for (const [light, opacity] of [[false, 0.3], [true, 0.24]]) {
    const m = await measure(light);
    assert.equal(m.markColour, m.outlineColour);
    assert.equal(m.regionDisplay, 'inline');
    assert.equal(m.regionOpacity, opacity);
    assert.equal(m.fillRule, 'evenodd');
    assert.ok(m.worldAligned);
    assert.deepEqual(m.tilePatterns, ['inline', 'inline', 'none']);
    assert.equal(m.searching, 'none');
  }
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
  const forced = await measure(false);
  assert.equal(forced.regionDisplay, 'none');
  assert.deepEqual(forced.tilePatterns, ['none', 'none', 'none']);
});
