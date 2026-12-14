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
  const mine=[el('M0'),el('M0f')],other=[el('M1')];
  let refuse=false;const asked=[];
  const sandbox={dragGroup:()=>null,movePreview:(id,t)=>({ok:!refuse,moves:{[id]:t}}),regionPreview:(id,plan)=>{asked.push(plan);return [{headId:'mine',d:'M9'},{headId:'other',d:'M1'}];},
    onDragStart(){},outlineEls:new Map([['mine',mine],['other',other]]),tileEls:new Map(),dropLayer:{replaceChildren(){}},
    h(){},toPixel:()=>({x:0,y:0}),size:60,id:'fixture',key,
  };
  const start=source.indexOf('  const place = (el, x, y)');
  const end=source.indexOf('  const setMark =',start);
  const aid=vm.runInNewContext(source.slice(start,end)+'\ndragAid;',sandbox);
  const it={id:'cell',x:0,y:0,local:{q:0,r:0}};
  aid.start('cell');aid.follow(it,{x:100,y:0},{q:1,r:0});
  assert.deepEqual(mine.map(e=>e.attributes.d),['M9','M9']);assert.equal(other[0].attributes.d,'M1');
  refuse=true;aid.follow(it,{x:200,y:0},{q:2,r:0});
  assert.deepEqual(mine.map(e=>e.attributes.d),['M0','M0f']);
  refuse=false;aid.follow(it,{x:100,y:0},{q:1,r:0});aid.stop();
  assert.deepEqual(mine.map(e=>e.attributes.d),['M0','M0f']);assert.equal(asked.length,2);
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
