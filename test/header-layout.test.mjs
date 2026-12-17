import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { cellMetrics } from '../public/cell-metrics.js';
import { statusDot, STATUS_TEXT, workCounts, childrenMap, sessionNode } from '../public/model.js';
import { queenModelStatus } from '../public/queen-tier.js';

const source = fs.readFileSync(new URL('../public/cell-view.js', import.meta.url), 'utf8');
const h = (tag, attrs, ...children) => ({ tag, attrs, style: {}, children: children.flat(Infinity).filter(n => n != null) });
const all = node => [node, ...(node.children || []).filter(n => typeof n === 'object').flatMap(all)];
const text = node => typeof node === 'string' ? node : node.children.map(text).join('');
const load = (name, deps = {}) => vm.runInNewContext(`(${source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}\\n`))[0]})`, { h, ...deps });
const bar = () => h('span', { class: 'hive-progress-inline' });
const progress = load('headProgress', { countsSentence: () => 'Full progress tooltip', progressBar: bar });
const weakQueen = load('weakQueen', { queenModelStatus, sessionNode });
const queen = load('queenPill', { statusDot, STATUS_TEXT, sessionLabel: () => 'Coordinator', launchState: () => null, relativeTime: () => 'earlier', weakQueen });

test('header orders identity, capacity, progress, needs, queen and settings', () => {
  const header = load('cellHeader', {
    cellMetrics, cellTitle: () => 'Title',
    queenPill: () => h('button', {}, 'Queen'), headProgress: progress,
    capacityControl: () => h('button', {}, '5/8 active'), settingsButton: () => h('button', {}, 'Settings'),
    settingsModal: () => null, attentionEl: () => null, noticesEl: () => null, isRetired: () => false,
  });
  const cell = { id: 'c', enabled: true, rootBeadId: 'root', requests: { r: { id: 'r', audience: 'human', state: 'open' } } };
  const ctx = { hive: { beads: { root: { id: 'root' }, done: { id: 'done', parentId: 'root', status: 'closed' } }, edges: [] }, ui: {}, graph: {} };
  assert.match(text(header(ctx, cell, { id: 'root' })), /All hives\/Title5\/8 active1\/1 closed1 need youQueenSettings/);
  assert.equal(all(header(ctx, cell, { id: 'root' })).filter(n => n.attrs?.class === 'hive-progress-inline').length, 1);
});

test('progress keeps its tooltip and empty state with shorter labels', () => {
  assert.equal(text(progress({ total: 20, closed: 12 })), '12/20 closed');
  assert.equal(progress({ total: 20, closed: 12 }).attrs.title, 'Full progress tooltip');
  assert.equal(text(progress({ total: 0, closed: 0 })), 'No work yet');
  assert.equal(progress(null), null);
});

for (const [status, expected] of [['working', 'Queen'], ['idle', 'Queen'], ['needs-you', 'Queen waiting for input'], ['exited', 'Queen stopped'], ['archived', 'Queen archived'], ['missing', 'Queen not on the board']]) {
  test(`queen pill represents ${status}`, () => {
    const cell = { id: 'c', enabled: true, queenSessionId: 'q' };
    const graph = { sessions: status === 'missing' ? [] : [{ sessionId: 'q', status, archived: status === 'archived', currentModel: 'claude-opus-5-5' }] };
    const pill = queen({ graph, hive: {} }, cell, () => {});
    assert.equal(text(pill), expected);
    assert.match(pill.attrs.title, new RegExp(STATUS_TEXT[statusDot(graph, 'q')]));
    assert.ok(all(pill).some(n => n.attrs?.['aria-hidden'] === 'true'));
  });
}

test('queen brief and missing-queen warnings remain visible', () => {
  const cell = { id: 'c', enabled: true, queenSessionId: 'q' };
  const ctx = { graph: { sessions: [{ sessionId: 'q', status: 'working', currentModel: 'claude-opus-5-5' }] }, hive: {} };
  for (const [state, label] of [['failed', 'brief not delivered'], ['uncertain', 'brief unconfirmed']]) {
    cell.activation = { sessionId: 'q', state };
    assert.equal(text(queen(ctx, cell, () => {})), `Queen · ${label}`);
  }
  cell.queenSessionId = null;
  assert.match(text(queen(ctx, cell, () => {})), /no queen/);
});

const catalog = [
  { id: 'claude', models: [{ value: 'opus', resolved: 'claude-opus-5-5' }, { value: 'sonnet', resolved: 'claude-sonnet-5-5' }, { value: 'opusplan', resolved: null }] },
  { id: 'codex', models: [{ value: 'gpt-6.1-sol', resolved: 'gpt-6.1-sol' }] },
];
const flag = pill => all(pill).find(n => n.attrs?.class === 'hive-queen-model-flag');

for (const [name, session, shown] of [
  ['observed Sonnet over a recorded Opus', { agent: 'claude', model: 'opus', currentModel: 'claude-sonnet-5-5' }, 'on claude-sonnet-5-5'],
  ['recorded Sonnet alias', { agent: 'claude', model: 'sonnet' }, 'on claude-sonnet-5-5'],
  ['observed Haiku', { agent: 'claude', currentModel: 'claude-haiku-5-5' }, 'on claude-haiku-5-5'],
  ['opusplan', { agent: 'claude', model: 'opusplan' }, 'on opusplan'],
  ['an older Opus', { agent: 'claude', currentModel: 'claude-opus-4-1' }, 'on claude-opus-4-1'],
  ['unset model', { agent: 'claude', model: null }, 'model unknown'],
  ['Default', { agent: 'claude', model: 'default' }, 'model unknown'],
  ['an older Codex Sol', { agent: 'codex', model: 'gpt-6-sol' }, 'on gpt-6-sol'],
  ['a Codex family below the tier', { agent: 'codex', currentModel: 'gpt-6.1-luna' }, 'on gpt-6.1-luna'],
]) test(`queen pill flags ${name}`, () => {
  const cell = { id: 'c', enabled: true, queenSessionId: 'q' };
  const ctx = { graph: { sessions: [{ sessionId: 'q', status: 'working', ...session }] }, hive: {}, api: { agents: () => catalog } };
  const pill = queen(ctx, cell, () => {});
  assert.equal(text(flag(pill)), `⚠ ${shown}`);
  assert.match(pill.attrs.class, /is-warn/);
  assert.match(pill.attrs.title, /Queens should be on a strong model: (claude-opus-5-5|gpt-6.1-sol) at high effort/);
});

for (const [name, session] of [
  ['recorded Opus', { agent: 'claude', model: 'opus' }],
  ['observed Opus with no record', { agent: 'claude', currentModel: 'claude-opus-5-5' }],
  ['a stronger Claude family', { agent: 'claude', currentModel: 'claude-fable-5-2' }],
  ['the Codex tier', { agent: 'codex', model: 'gpt-6.1-sol' }],
  ['a newer Codex Sol', { agent: 'codex', currentModel: 'gpt-6.2-sol' }],
  ['an agent without a tier', { agent: 'gemini', model: null }],
]) test(`queen pill does not flag ${name}`, () => {
  const cell = { id: 'c', enabled: true, queenSessionId: 'q' };
  const ctx = { graph: { sessions: [{ sessionId: 'q', status: 'working', ...session }] }, hive: {}, api: { agents: () => catalog } };
  const pill = queen(ctx, cell, () => {});
  assert.equal(flag(pill), undefined);
  assert.equal(text(pill), 'Queen');
  assert.doesNotMatch(pill.attrs.class, /is-warn/);
});

test('a recorded alias is not judged without the agents catalog', () => {
  const ctx = (model) => ({ graph: { sessions: [{ sessionId: 'q', agent: 'claude', model }] }, api: {} });
  assert.equal(weakQueen(ctx('opus'), { queenSessionId: 'q' }), null);
  assert.equal(weakQueen(ctx(null), { queenSessionId: 'q' }).state, 'unknown');
  assert.equal(weakQueen(ctx('claude-sonnet-5-5'), { queenSessionId: 'q' }).state, 'weak');
});

test('captured snapshots are never flagged', () => {
  assert.equal(weakQueen({ graph: { sessions: [{ sessionId: 'q', agent: 'claude', model: 'sonnet' }] }, api: { agents: () => catalog } }, { queenSessionId: 'q', snapshot: { sessions: {} } }), null);
});

test('history lives beside Show done with a Details fallback when the map is absent', () => {
  const map = fs.readFileSync(new URL('../public/hive-view.js', import.meta.url), 'utf8');
  const controls = map.slice(map.indexOf('viewControls:', map.indexOf('function cellMap(')), map.indexOf('overlay:', map.indexOf('function cellMap(')));
  assert.match(controls, /'Show done'\),\s*cell.enabled && !cell.snapshot \? closedButton\(ctx, cell/);
  const header = source.match(/function cellHeader\([\s\S]*?\n}\n/)[0];
  assert.doesNotMatch(header, /closedButton/);
  assert.match(source, /cell.enabled && !cell.snapshot && \(!root \|\| ui.inspecting\(\)\) \? closedButton\(ctx, cell\)/);
});

test('closed workstream menu entry preserves its drawer action and tooltip', () => {
  const src = fs.readFileSync(new URL('../public/workstream-view.js', import.meta.url), 'utf8');
  const forms = new Map();
  const closedButton = vm.runInNewContext(`(${src.match(/function closedButton\([\s\S]*?\n}\n/)[0]})`, {
    h, closedWorkstreams: () => [['closed', {}]], closedKey: id => `closed:${id}`,
    completeKey: id => `wscomplete:${id}`, focusKey() {},
  });
  const ctx = { hive: {}, ui: { form: key => forms.get(key), setForm: (key, value) => forms.set(key, value) } };
  const button = closedButton(ctx, { id: 'c' }, 'hive-zoom-btn');
  assert.equal(text(button), 'Closed clusters (1)');
  assert.equal(button.attrs.class, 'hive-zoom-btn');
  assert.match(button.attrs.title, /history.*reopening/);
  button.attrs.onclick();
  assert.ok(forms.get('closed:c'));
  assert.equal(closedButton(ctx, { id: 'c' }).attrs['aria-expanded'], 'true');
});

test('header uses wrapping groups and matching shorter bars at narrow widths', () => {
  const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.hive-cellhead-top \{ flex-wrap: wrap; min-width: 0; font-size: 12\.5px; }/);
  assert.match(css, /\.hive-cellstate \{[^}]*flex-wrap: wrap;/);
  assert.match(css, /\.hive-cellhead \.hive-progress-inline,\s*\.hive-capacity-count \.hive-progress-inline \{ width: 56px; flex: 0 0 56px;/);
});


test('off and captured hives preserve their queen labels', () => {
  assert.equal(text(queen({ graph: {}, hive: {} }, { id: 'c', enabled: false }, () => {})), 'Queen');
  assert.equal(text(queen({ graph: {}, hive: {} }, { id: 'c', snapshot: { capturedAt: 'capture' } }, () => {})), 'Captured snapshot, earlier: read only');
});

test('header text shares one size while pills retain theme colours and geometry', () => {
  const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const declarations = selector => rules.filter(([, selectors]) => selectors.split(',').some(s => s.trim() === selector)).map(([, , body]) => body).join('\n');
  for (const selector of ['.hive-celltitle', ...['hive-counts', 'hive-queen-pill', 'hive-pill-btn', 'hive-setup-pill', 'hive-badge', 'hive-capacity-note'].map(name => `.hive-cellhead-top .${name}`)]) {
    assert.match(declarations(selector), /font-size: inherit;/, selector);
  }
  assert.match(declarations('.hive-queen-pill'), /border-radius: 999px;/);
  assert.match(declarations('.hive-queen-pill'), /background: var\(--hive-wax\);/);
  assert.match(declarations('.hive-dot-inline.hive-dot-needs'), /background: var\(--red\);/);
});
