import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom, walk, fire, press } from './helpers/dom.mjs';
import { cellTitle, cellGoalForm, beadTitle } from '../public/cell-settings.js';
import { buildGraph } from '../server/bead-model.js';
import { configHandlers } from '../server/handlers.js';
import { fixture as ownershipFixture } from './ownership.test.mjs';

function fixture() {
  const f = ownershipFixture();
  f.live.root.updated_at = 'v1';
  return f;
}

function uiFixture(t) {
  installDom(t);
  const previousFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = fn => fn();
  t.after(() => { globalThis.requestAnimationFrame = previousFrame; });
  const forms = new Map(), sent = [];
  const cell = { id: 'c', taskId: 't', rootBeadId: 'root', enabled: true };
  const ctx = {
    graph: { tasks: { tasks: [{ id: 't', name: 'Old name' }] } },
    hive: { beads: { root: { goal: 'Old goal', acceptance: 'Old done', updatedAt: 'v1' } } },
    ui: { form: k => forms.get(k), setForm: (k, v) => forms.set(k, v), patchForm: (k, v) => forms.set(k, { ...forms.get(k), ...v }) },
    send: (msg, options) => sent.push({ msg, options }),
  };
  const draw = (render = cellTitle) => { document.body.replaceChildren(render(ctx, cell)); return document.body.children[0]; };
  return { ctx, cell, forms, sent, draw };
}

test('title renames inline with an accessible input; Escape cancels; failures keep the draft', t => {
  const f = uiFixture(t);
  f.draw().click();
  let form = f.draw();
  let input = walk(form).find(el => el.tagName === 'input');
  assert.equal(input.getAttribute('aria-label'), 'Hive name');
  input.value = 'New name'; fire(input, 'input');
  press(form, 'Escape');
  assert.equal(f.draw().textContent, 'Old name');
  assert.equal(f.sent.length, 0);
  f.draw().click(); form = f.draw();
  input = walk(form).find(el => el.tagName === 'input');
  input.value = 'New name'; fire(input, 'input');
  fire(form, 'submit');
  assert.deepEqual(f.sent[0].msg, { type: 'hive-cell-rename', cellId: 'c', name: 'New name' });
  f.sent[0].options.onReply({ ok: false, error: 'Rename failed' });
  assert.match(f.draw().textContent, /Rename failed/);
  assert.equal(f.forms.get('rename:c').name, 'New name');
  fire(f.draw(), 'submit');
  f.ctx.graph.tasks.tasks[0].name = 'New name';
  f.sent[1].options.onReply({ ok: true });
  assert.equal(f.draw().textContent, 'New name');
});

test('goal settings submit markdown, retain failed drafts and update the saved revision', t => {
  const f = uiFixture(t);
  let form = f.draw(cellGoalForm);
  const fields = walk(form).filter(el => el.tagName === 'textarea');
  for (const [i, value] of ['# New goal', '- New acceptance'].entries()) { fields[i].value = value; fire(fields[i], 'input'); }
  fire(form, 'submit');
  assert.deepEqual(f.sent[0].msg, { type: 'hive-cell-goal', cellId: 'c', goal: '# New goal', acceptance: '- New acceptance', expectedUpdatedAt: 'v1' });
  f.sent[0].options.onReply({ ok: false, error: 'Store unavailable' });
  assert.match(f.draw(cellGoalForm).textContent, /Store unavailable/);
  fire(f.draw(cellGoalForm), 'submit');
  f.sent[1].options.onReply({ ok: true, updatedAt: 'v2' });
  assert.match(f.draw(cellGoalForm).textContent, /Description and done when saved/);
  assert.equal(f.forms.get('goal:c').expectedUpdatedAt, 'v2');
});

for (const mode of ['snapshot', 'retired']) test(`${mode} title and goal stay read only, including existing drafts`, t => {
  const f = uiFixture(t);
  f.draw().click();
  f.cell[mode] = {};
  assert.equal(f.draw().tagName, 'span');
  const form = f.draw(cellGoalForm);
  assert.ok(walk(form).filter(el => el.tagName === 'textarea').every(el => el.getAttribute('disabled') === ''));
  fire(form, 'submit');
  assert.equal(f.sent.length, 0);
});

async function request(f, type, values) {
  let reply;
  await configHandlers.find(h => h.type === type).handler({ cellId: 'cell', ...(type === 'hive-cell-goal' ? { expectedUpdatedAt: 'v1' } : {}), ...values }, f.host, r => { reply = r; });
  return reply;
}

test('rename handler calls the host task API, rebuilds the board and reports a refusal', async () => {
  const f = fixture();
  const renames = [];
  let rebuilds = 0;
  f.host.tasks.rename = (id, name) => { renames.push([id, name]); return true; };
  f.host.rebuild = () => { rebuilds++; };
  assert.equal((await request(f, 'hive-cell-rename', { name: ' Renamed hive ' })).ok, true);
  assert.deepEqual(renames, [['task', 'Renamed hive']]);
  assert.equal(rebuilds, 1);
  f.host.tasks.rename = () => false;
  const reply = await request(f, 'hive-cell-rename', { name: 'Another' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /could not be renamed/);
  for (const name of ['', ' '.repeat(5), 'x'.repeat(201), 7]) assert.equal((await request(f, 'hive-cell-rename', { name })).ok, false);
});

test('goal handler writes root fields as human history and records and delivers human input', async () => {
  const f = fixture();
  const writes = [], deliveries = [];
  f.rt.beads.update = async (id, patch, actor, check) => {
    check({ issues: Object.values(f.live) });
    writes.push({ id, patch, actor });
    return { updated_at: 'v2' };
  };
  f.host.deliver = async (sid, body) => { deliveries.push({ sid, body }); return { delivered: true }; };
  const reply = await request(f, 'hive-cell-goal', { goal: '# New goal', acceptance: '- Done' });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual(writes, [{ id: 'root', patch: { goal: '# New goal', acceptance: '- Done' }, actor: 'aw:human' }]);
  const message = f.doc().conversation.cell[0];
  assert.equal(message.author, 'human');
  assert.equal(message.beadId, 'root');
  assert.match(message.text, /edited.*Description and Done when/);
  assert.equal(deliveries[0].sid, 'queen');
  assert.match(deliveries[0].body, /edited.*Description and Done when/);
  assert.equal(Object.values(f.doc().operations)[0].state, 'applied');
  assert.equal(reply.updatedAt, 'v2');
});

for (const mode of ['snapshot', 'retired']) test(`${mode} handlers reject title and goal writes`, async () => {
  const f = fixture();
  f.doc().cells.cell[mode] = {};
  let writes = 0;
  f.host.tasks.rename = () => { writes++; };
  f.rt.beads.update = () => { writes++; };
  assert.equal((await request(f, 'hive-cell-rename', { name: 'New' })).ok, false);
  assert.equal((await request(f, 'hive-cell-goal', { goal: 'New', acceptance: 'Done' })).ok, false);
  assert.equal(writes, 0);
});

test('stale goal saves and backend failures are reported without recording human input', async () => {
  const f = fixture();
  f.live.root.updated_at = 'newer';
  let writes = 0;
  f.rt.beads.update = async (id, patch, actor, check) => { check({ issues: Object.values(f.live) }); writes++; };
  const stale = await request(f, 'hive-cell-goal', { goal: 'New', acceptance: 'Done', expectedUpdatedAt: 'older' });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'stale');
  assert.equal(writes, 0);
  assert.equal(f.doc().conversation.cell, undefined);
  f.rt.beads.update = async () => { throw Object.assign(new Error('Write refused'), { code: 'refused' }); };
  const failed = await request(f, 'hive-cell-goal', { goal: 'New', acceptance: 'Done' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'Write refused');
  assert.equal(f.doc().conversation.cell, undefined);
});

test('maximum length goal fields still produce human input, and failed delivery preserves it', async () => {
  const f = fixture();
  f.rt.beads.update = async (id, patch, actor, check) => { check({ issues: Object.values(f.live) }); Object.assign(f.live[id], { description: patch.goal, acceptance_criteria: patch.acceptance }); return {}; };
  f.host.deliver = async () => { throw new Error('Queen unavailable'); };
  const reply = await request(f, 'hive-cell-goal', { goal: 'g'.repeat(20000), acceptance: 'a'.repeat(20000) });
  assert.equal(reply.ok, true);
  assert.equal(f.doc().conversation.cell[0].author, 'human');
  assert.equal(reply.delivery.state, 'uncertain');
});

test('an off hive can save its goal and keeps human input for the queen', async () => {
  const f = fixture();
  f.doc().cells.cell.enabled = false;
  f.rt.beads.update = async (id, patch, actor, check) => { check({ issues: Object.values(f.live) }); Object.assign(f.live[id], { description: patch.goal, acceptance_criteria: patch.acceptance }); return {}; };
  const reply = await request(f, 'hive-cell-goal', { goal: 'New goal', acceptance: 'Done' });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(f.doc().conversation.cell[0].author, 'human');
});

test('goal drafts initialize from the root when it arrives after settings opens', t => {
  const f = uiFixture(t);
  const root = f.ctx.hive.beads.root;
  delete f.ctx.hive.beads.root;
  let form = f.draw(cellGoalForm);
  assert.equal(f.forms.has('goal:c'), false);
  fire(form, 'submit');
  assert.equal(f.sent.length, 0);
  f.ctx.hive.beads.root = root;
  form = f.draw(cellGoalForm);
  assert.deepEqual(walk(form).filter(el => el.tagName === 'textarea').map(el => el.value), ['Old goal', 'Old done']);
  fire(form, 'submit');
  assert.equal(f.sent[0].msg.expectedUpdatedAt, 'v1');
});

test('goal saves require a revision and refuse incomplete exports', async () => {
  const f = fixture();
  let writes = 0;
  f.rt.beads.update = async (id, patch, actor, check) => { check({ issues: Object.values(f.live), errors: ['missing row'] }); writes++; };
  for (const expectedUpdatedAt of [undefined, null, '', 5, 'v1']) {
    const reply = await request(f, 'hive-cell-goal', { goal: '', acceptance: '', expectedUpdatedAt });
    assert.equal(reply.ok, false);
  }
  assert.equal(writes, 0);
});

test('goal save rereads the revision when bd omits updated_at in its write reply', async () => {
  const f = fixture();
  f.rt.beads.update = async (id, patch, actor, check) => { check({ issues: Object.values(f.live) }); Object.assign(f.live[id], { description: patch.goal, acceptance_criteria: patch.acceptance, updated_at: 'v2' }); return {}; };
  const reply = await request(f, 'hive-cell-goal', { goal: 'New', acceptance: 'Done' });
  assert.equal(reply.ok, true);
  assert.equal(reply.updatedAt, 'v2');
});

test('a goal save reply without a revision disables further saves until settings reloads', t => {
  const f = uiFixture(t);
  fire(f.draw(cellGoalForm), 'submit');
  f.sent[0].options.onReply({ ok: true });
  const form = f.draw(cellGoalForm);
  assert.ok(walk(form).filter(el => el.tagName === 'textarea').every(el => el.getAttribute('disabled') === ''));
  fire(form, 'submit');
  assert.equal(f.sent.length, 1);
});

test('a concurrent change during revision reread requires reopening instead of adopting its revision', async () => {
  const f = fixture();
  f.rt.beads.update = async (id, patch, actor, check) => { check({ issues: Object.values(f.live) }); return {}; };
  f.live.root.description = 'Another edit';
  const reply = await request(f, 'hive-cell-goal', { goal: 'New', acceptance: 'Done' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'partial');
  assert.match(reply.error, /changed again/);
});

function renameFixture() {
  const f = fixture();
  const writes = [];
  f.rt.beads.update = async (id, patch, actor, check) => {
    check({ issues: Object.values(f.live) });
    writes.push({ id, patch, actor });
    Object.assign(f.live[id], patch);
    return {};
  };
  return { f, writes, rename: values => request(f, 'hive-bead-rename', values) };
}

test('bead rename writes the title as human history for clusters and open cells', async () => {
  const { f, writes, rename } = renameFixture();
  for (const [beadId, title] of [['ws', ' Renamed cluster '], ['a', 'Renamed cell']]) {
    const reply = await rename({ beadId, title });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.title, title.trim());
  }
  assert.deepEqual(writes, [
    { id: 'ws', patch: { title: 'Renamed cluster' }, actor: 'aw:human' },
    { id: 'a', patch: { title: 'Renamed cell' }, actor: 'aw:human' },
  ]);
  const ops = Object.values(f.doc().operations);
  assert.deepEqual(ops.map(o => [o.kind, o.actor, o.state, o.intent.fields]), [['update-bead', 'aw:human', 'applied', ['title']], ['update-bead', 'aw:human', 'applied', ['title']]]);
  assert.equal((await rename({ beadId: 'a', title: 'Renamed cell' })).ok, true);
  assert.equal(writes.length, 2, 'an unchanged title writes nothing');
});

test('bead rename refuses bad titles, closed, root and foreign cells, and read-only hives', async () => {
  for (const title of ['', '   ', 'x'.repeat(201), 7, undefined]) {
    const { writes, rename } = renameFixture();
    assert.equal((await rename({ beadId: 'a', title })).ok, false, JSON.stringify(title));
    assert.equal(writes.length, 0);
  }
  assert.equal((await renameFixture().rename({ beadId: 'a', title: 'x'.repeat(200) })).ok, true);
  for (const beadId of ['root', 'c', 'missing', 'not an id']) {
    const { writes, rename } = renameFixture();
    assert.equal((await rename({ beadId, title: 'New' })).ok, false, beadId);
    assert.equal(writes.length, 0);
  }
  for (const setup of [
    f => { f.live.a.status = 'closed'; f.rt.snapshots.graph = buildGraph(Object.values(f.live)); },
    f => { f.doc().cells.cell.snapshot = {}; },
    f => { f.doc().cells.cell.retired = {}; },
    f => { f.doc().cells.cell.enabled = false; },
  ]) {
    const { f, writes, rename } = renameFixture();
    setup(f);
    const reply = await rename({ beadId: 'a', title: 'New' });
    assert.equal(reply.ok, false);
    assert.equal(writes.length, 0);
  }
});

test('bead rename rechecks the fresh export and refuses a cell closed meanwhile', async () => {
  const { f, writes, rename } = renameFixture();
  f.live.a.status = 'closed';
  const reply = await rename({ beadId: 'a', title: 'New' });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /closed/);
  assert.equal(writes.length, 0);
  assert.equal(f.live.a.title, 'a');
});

function beadFixture(t, bead) {
  const f = uiFixture(t);
  f.bead = { id: 'b1', title: 'Old title', kind: 'workstream', status: 'open', ...bead };
  f.drawBead = () => { document.body.replaceChildren(beadTitle(f.ctx, f.cell, f.bead)); return document.body.children[0]; };
  return f;
}

test('bead title renames inline like a topic title; Escape cancels; failures keep the draft', t => {
  const f = beadFixture(t);
  let head = f.drawBead();
  const open = walk(head).find(el => el.tagName === 'button');
  assert.equal(open.getAttribute('aria-label'), 'Rename cluster: Old title');
  open.click();
  let form = f.drawBead();
  let input = walk(form).find(el => el.tagName === 'input');
  assert.equal(input.getAttribute('aria-label'), 'Cluster title');
  assert.equal(input.value, 'Old title');
  input.value = 'Draft'; fire(input, 'input');
  press(form, 'Escape');
  assert.equal(f.drawBead().textContent, 'Old title');
  assert.equal(f.sent.length, 0);
  walk(f.drawBead()).find(el => el.tagName === 'button').click();
  form = f.drawBead();
  input = walk(form).find(el => el.tagName === 'input');
  input.value = '   '; fire(input, 'input');
  fire(form, 'submit');
  assert.equal(f.sent.length, 0, 'blank titles are not sent');
  input.value = ' New title '; fire(input, 'input');
  fire(form, 'submit');
  assert.deepEqual(f.sent[0].msg, { type: 'hive-bead-rename', cellId: 'c', beadId: 'b1', title: 'New title' });
  f.sent[0].options.onReply({ ok: false, error: 'Rename failed' });
  assert.match(f.drawBead().textContent, /Rename failed/);
  assert.equal(f.forms.get('beadRename').title, ' New title ');
  fire(f.drawBead(), 'submit');
  f.sent[1].options.onReply({ ok: true, title: 'New title' });
  assert.equal(f.forms.get('beadRename'), null);
});

for (const [name, setup] of [
  ['closed', f => { f.bead.status = 'closed'; }],
  ['root', f => { f.bead.id = 'root'; }],
  ['snapshot', f => { f.cell.snapshot = {}; }],
  ['retired', f => { f.cell.retired = {}; }],
  ['off', f => { f.cell.enabled = false; }],
]) test(`${name} bead title is plain text, even with a draft`, t => {
  const f = beadFixture(t, { kind: 'work' });
  walk(f.drawBead()).find(el => el.tagName === 'button').click();
  setup(f);
  const head = f.drawBead();
  assert.equal(head.tagName, 'h3');
  assert.equal(walk(head).some(el => el.tagName === 'button' || el.tagName === 'input'), false);
});

for (const outcome of ['success', 'failure']) test(`a late ${outcome} reply for one rename leaves another item's draft alone`, t => {
  for (const other of ['same hive', 'other hive', 'reopened']) {
    const f = beadFixture(t);
    const notices = [];
    f.ctx.notice = (...args) => notices.push(args);
    walk(f.drawBead()).find(el => el.tagName === 'button').click();
    let form = f.drawBead();
    let input = walk(form).find(el => el.tagName === 'input');
    input.value = 'A title'; fire(input, 'input');
    fire(form, 'submit');
    assert.equal(f.forms.get('beadRename').saving, true);
    const pendingA = f.sent[0].options;
    if (other === 'other hive') f.cell = { ...f.cell, id: 'c2' };
    if (other !== 'reopened') f.bead = { ...f.bead, id: 'b2', title: 'B title' };
    else f.forms.set('beadRename', null);
    walk(f.drawBead()).find(el => el.tagName === 'button').click();
    form = f.drawBead();
    input = walk(form).find(el => el.tagName === 'input');
    input.value = 'Unsaved draft'; fire(input, 'input');
    const before = { ...f.forms.get('beadRename') };
    pendingA.onReply(outcome === 'success' ? { ok: true } : { ok: false, error: 'A failed' });
    assert.deepEqual(f.forms.get('beadRename'), before, other);
    assert.equal(before.saving, undefined);
    assert.equal(before.title, 'Unsaved draft');
    assert.equal(notices.length, outcome === 'success' ? 0 : 1, other);
    if (outcome === 'failure') assert.match(notices[0][0], /A failed/);
    fire(f.drawBead(), 'submit');
    assert.deepEqual(f.sent[1].msg, { type: 'hive-bead-rename', cellId: f.cell.id, beadId: f.bead.id, title: 'Unsaved draft' });
  }
});
