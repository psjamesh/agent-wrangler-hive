import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { key, neighbour, DIRECTIONS } from '../public/hex-layout.js';

const source=fs.readFileSync(new URL('../public/hex-grid.js',import.meta.url),'utf8');

test('pointer release uses the drop resolver and arrow keys use the exact one-step move',()=>{
  const events={},moves=[],drops=[];
  const g={classList:{add(){},remove(){}},setPointerCapture(){},setAttribute(){},addEventListener:(name,fn)=>{events[name]=fn;}};
  const sandbox={key,neighbour,DIRECTIONS,DRAG_THRESHOLD:6,requestAnimationFrame:()=>1,cancelAnimationFrame(){},args:{
    g,it:{id:'child',x:0,y:0,local:{q:0,r:0}},toWorld:(e)=>({x:e.clientX,y:e.clientY}),snap:(p)=>({q:p.x/10,r:0}),
    onMove:(id,p)=>moves.push(p),onDrop:(id,p)=>drops.push(p),onDragState(){},aid:()=>({start(){},follow(){},stop(){}}),
  }};
  vm.runInNewContext(source.slice(source.indexOf('function wireTile('))+'\nwireTile(args);',sandbox);
  const event=(extra={})=>({button:0,pointerType:'mouse',pointerId:1,clientX:0,clientY:0,stopPropagation(){},preventDefault(){},...extra});
  events.pointerdown(event());events.pointermove(event({clientX:20}));events.pointerup(event({clientX:20}));
  assert.deepEqual(drops,[{q:2,r:0}]);assert.equal(moves.length,0);
  events.keydown(event({key:'ArrowRight',shiftKey:true}));
  assert.deepEqual(moves,[{q:1,r:0}]);assert.equal(drops.length,1);
});

test('all descendant outlines follow and reset with the dragged constellation',()=>{
  const outline=()=>({classes:new Set(),attributes:{},classList:{add(...names){for(const name of names)this.owner.classes.add(name);},remove(...names){for(const name of names)this.owner.classes.delete(name);}},setAttribute(k,v){this.attributes[k]=v;},removeAttribute(k){delete this.attributes[k];}});
  const parent=outline(),child=outline(),childFill=outline(),unrelated=outline(),unrelatedFill=outline();
  for(const o of [parent,child,childFill,unrelated,unrelatedFill])o.classList.owner=o;
  const sandbox={dragGroup:()=>({ids:['parent'],outlines:['parent','child']}),movePreview:()=>({ok:true,moves:{}}),regionPreview:null,
    onDragStart(){},outlineEls:new Map([['parent',[parent]],['child',[child,childFill]],['other',[unrelated,unrelatedFill]]]),tileEls:new Map(),dropLayer:{replaceChildren(){}},
    h(){},toPixel(){},size:60,id:'fixture',key,
  };
  const start=source.indexOf('  const place = (el, x, y)');
  const end=source.indexOf('  const setMark =',start);
  const aid=vm.runInNewContext(source.slice(start,end)+'\ndragAid;',sandbox);
  aid.start('parent');aid.follow({id:'parent',x:0,y:0,local:{q:0,r:0}},{x:10,y:20},{q:1,r:0});
  assert.equal(parent.attributes.transform,'translate(10.0 20.0)');
  assert.equal(child.attributes.transform,'translate(10.0 20.0)');
  assert.equal(childFill.attributes.transform,'translate(10.0 20.0)');
  assert.ok(childFill.classes.has('is-travelling'));
  assert.equal(unrelated.attributes.transform,undefined);
  assert.equal(unrelatedFill.attributes.transform,undefined);
  aid.stop();
  assert.equal(parent.attributes.transform,undefined);assert.equal(child.attributes.transform,undefined);
  assert.equal(childFill.attributes.transform,undefined);assert.ok(!childFill.classes.has('is-travelling'));
});

test('a single-cell drag reshapes outlines and fills from the region preview and restores them on stop',()=>{
  const el=(d)=>({attributes:{d},classList:{add(){},remove(){}},getAttribute(k){return this.attributes[k]??null;},setAttribute(k,v){this.attributes[k]=v;},removeAttribute(k){delete this.attributes[k];}});
  const mine=[el('M0'),el('M0f')],other=[el('M1'),el('M1f')];
  let refuse=false;const asked=[];
  const sandbox={dragGroup:()=>null,movePreview:(id,t)=>({ok:!refuse,moves:{[id]:t}}),regionPreview:(id,plan)=>{asked.push(plan);return [{headId:'mine',d:'M9',pattern:0},{headId:'other',d:'M1',pattern:null}];},
    onDragStart(){},outlineEls:new Map([['mine',mine],['other',other]]),tileEls:new Map(),dropLayer:{replaceChildren(){}},
    h(){},toPixel:()=>({x:0,y:0}),size:60,id:'fixture',key,
  };
  const start=source.indexOf('  const place = (el, x, y)');
  const end=source.indexOf('  const setMark =',start);
  const aid=vm.runInNewContext(source.slice(start,end)+'\ndragAid;',sandbox);
  const it={id:'cell',x:0,y:0,local:{q:0,r:0}};
  aid.start('cell');aid.follow(it,{x:100,y:0},{q:1,r:0});
  assert.deepEqual(mine.map(e=>e.attributes.d),['M9','M9']);assert.deepEqual(other.map(e=>e.attributes.d),['M1','']);
  refuse=true;aid.follow(it,{x:200,y:0},{q:2,r:0});
  assert.deepEqual(mine.map(e=>e.attributes.d),['M0','M0f']);
  refuse=false;aid.follow(it,{x:100,y:0},{q:1,r:0});aid.stop();
  assert.deepEqual(mine.map(e=>e.attributes.d),['M0','M0f']);assert.deepEqual(other.map(e=>e.attributes.d),['M1','M1f']);assert.equal(asked.length,2);
});

test('a group drag moves its regions rigidly without asking for a region preview',()=>{
  const outline={attributes:{d:'M0'},classList:{add(){},remove(){}},getAttribute(k){return this.attributes[k]??null;},setAttribute(k,v){this.attributes[k]=v;},removeAttribute(k){delete this.attributes[k];}};
  let asked=0;
  const sandbox={dragGroup:()=>({ids:['head'],outlines:['head']}),movePreview:()=>({ok:true,moves:{}}),regionPreview:()=>{asked++;return [];},
    onDragStart(){},outlineEls:new Map([['head',[outline]]]),tileEls:new Map(),dropLayer:{replaceChildren(){}},h(){},toPixel(){},size:60,id:'fixture',key,
  };
  const start=source.indexOf('  const place = (el, x, y)');
  const aid=vm.runInNewContext(source.slice(start,source.indexOf('  const setMark =',start))+'\ndragAid;',sandbox);
  aid.start('head');aid.follow({id:'head',x:0,y:0,local:{q:0,r:0}},{x:10,y:0},{q:1,r:0});aid.stop();
  assert.equal(asked,0);assert.equal(outline.attributes.d,'M0');
});

test('a single-cell drag keeps the dragged tile pattern anchored to the map and restores it on stop',()=>{
  const node=(attrs)=>({attributes:{...attrs},classList:{add(){},remove(){}},getAttribute(k){return this.attributes[k]??null;},setAttribute(k,v){this.attributes[k]=v;},removeAttribute(k){delete this.attributes[k];}});
  const path=node({d:'H10,20'}),wrap=Object.assign(node({transform:'translate(-10 -20)'}),{firstChild:path});
  const sandbox={dragGroup:()=>null,movePreview:null,regionPreview:null,form:{at:(x,y)=>`H${x},${y}`},
    onDragStart(){},outlineEls:new Map(),tileEls:new Map([['cell',{g:node({}),it:{id:'cell',x:10,y:20},pattern:wrap}]]),dropLayer:{replaceChildren(){}},h(){},toPixel(){},size:60,id:'fixture',key,
  };
  const start=source.indexOf('  const place = (el, x, y)');
  const aid=vm.runInNewContext(source.slice(start,source.indexOf('  const setMark =',start))+'\ndragAid;',{...sandbox,movePreview:()=>null});
  const it={id:'cell',x:10,y:20,local:{q:0,r:0}};
  aid.start('cell');aid.follow(it,{x:47.25,y:-3},{q:1,r:0});
  assert.equal(wrap.attributes.transform,'translate(-47.3 3)');assert.equal(path.attributes.d,'H47.3,-3');
  aid.stop();
  assert.equal(wrap.attributes.transform,'translate(-10 -20)');assert.equal(path.attributes.d,'H10,20');
});

test('pointer-dragging a lone cell leaves its pattern with no net translation against the map, then restores it',async t=>{
  const { installDom } = await import('./helpers/dom.mjs');
  const { hexTile, hexPath, tilePattern } = await import('../public/hex-grid.js');
  installDom(t);
  const form=hexTile(55.2),pattern=tilePattern(form,'url(#p)','10.0','20.0');
  const events={},attrs={transform:'translate(10.0 20.0)'};let frame=null;
  const g={classList:{add(){},remove(){}},setPointerCapture(){},releasePointerCapture(){},setAttribute(k,v){attrs[k]=v;},getAttribute(k){return attrs[k];},addEventListener(k,fn){events[k]=fn;}};
  const it={id:'a',x:10,y:20,local:{q:0,r:0}};
  const start=source.indexOf('  const place = (el, x, y)');
  const shared={key,form,DRAG_THRESHOLD:6,requestAnimationFrame:fn=>(frame=fn,1),cancelAnimationFrame(){},dragGroup:()=>null,movePreview:()=>null,regionPreview:null,onDragStart(){},outlineEls:new Map(),tileEls:new Map([['a',{g,it,pattern}]]),dropLayer:{replaceChildren(){}},h(){},toPixel(){},size:60,id:'fixture'};
  const aid=vm.runInNewContext(source.slice(start,source.indexOf('  const setMark =',start))+'\ndragAid;',shared);
  vm.runInNewContext(source.slice(source.indexOf('function wireTile('))+'\nwireTile(args);',{...shared,args:{g,it,toWorld:e=>({x:e.clientX,y:e.clientY}),snap:()=>({q:1,r:0}),onMove(){},onDrop(){},onDragState(){},aid:()=>aid}});
  const event={button:0,pointerType:'mouse',pointerId:1,clientX:10,clientY:20,stopPropagation(){},preventDefault(){}};
  const x=(s,i)=>Number(s.match(/translate\((\S+) (\S+)\)/)[i]);
  events.pointerdown(event);events.pointermove({...event,clientX:113.9,clientY:-7});frame?.();
  assert.equal(x(attrs.transform,1)+x(pattern.getAttribute('transform'),1),0);
  assert.equal(x(attrs.transform,2)+x(pattern.getAttribute('transform'),2),0);
  assert.equal(pattern.firstChild.getAttribute('d'),hexPath(55.2,0.14,-30,113.9,-7));
  events.pointerup({...event,clientX:113.9,clientY:-7});
  assert.equal(pattern.getAttribute('transform'),'translate(-10 -20)');
  assert.equal(pattern.firstChild.getAttribute('d'),hexPath(55.2,0.14,-30,10,20));
});
