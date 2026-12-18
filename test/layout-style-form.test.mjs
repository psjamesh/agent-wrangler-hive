import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { layoutStyle } from '../public/hub-layout.js';

const h = (tag, attrs, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(x => x != null) });
const walk = el => el && typeof el === 'object' ? [el, ...el.children.flatMap(walk)] : [];
const text = el => typeof el === 'string' ? el : el.children.map(text).join('');
const source = fs.readFileSync(new URL('../public/layout-style-setting.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '').replace(/export /g, '');
const drawn = { cellId: 'one', base: 'b1', positions: { c1: { q: 2, r: 0 } } };
const draw = vm.runInNewContext(source + '\nlayoutStyleForm', { h, layoutStyle, drawnFor: (ui, id) => (id === drawn.cellId ? drawn : null) });

test('Layout setting shows both styles, defaults to Compact and saves the choice', () => {
  const forms = new Map(), sent = [];
  const ctx = { ui: { form: k => forms.get(k), setForm: (k, v) => forms.set(k, v), patchForm: (k, v) => forms.set(k, { ...forms.get(k), ...v }) }, send: (msg, options) => sent.push({ msg, options }) };
  const cell = { id: 'one' };
  let tree = draw(ctx, cell);
  const radios = walk(tree).filter(el => el.tag === 'input' && el.attrs.type === 'radio');
  assert.deepEqual(radios.map(el => el.attrs.value), ['compact', 'hub']);
  assert.equal(radios.find(el => el.attrs.checked).attrs.value, 'compact');
  assert.match(text(tree), /Hub and spokes/);
  assert.equal(walk(tree).find(el => el.tag === 'button').attrs.disabled, true);
  radios[1].attrs.onchange();
  tree = draw(ctx, cell);
  assert.equal(walk(tree).find(el => el.tag === 'button').attrs.disabled, false);
  tree.attrs.onsubmit({ preventDefault() {} });
  tree.attrs.onsubmit({ preventDefault() {} });
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0].msg)), { type: 'hive-layout-style', cellId: 'one', value: 'hub', positions: { c1: { q: 2, r: 0 } }, base: 'b1' });
  sent[0].options.onReply({ ok: false, error: 'Save failed' });
  assert.ok(walk(draw(ctx, cell)).some(el => el.children.includes('Save failed')));
  draw(ctx, cell).attrs.onsubmit({ preventDefault() {} });
  sent[1].options.onReply({ ok: true });
  assert.ok(walk(draw(ctx, { id: 'one', layoutStyle: 'hub' })).some(el => el.children.includes('Layout saved.')));
  const saved = walk(draw({ ...ctx, ui: { ...ctx.ui, form: () => null, setForm() {} } }, { id: 'two', layoutStyle: 'hub' }));
  assert.equal(saved.find(el => el.tag === 'input' && el.attrs.checked).attrs.value, 'hub');
});
