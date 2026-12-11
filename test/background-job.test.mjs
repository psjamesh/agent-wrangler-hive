import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { beadTile, primaryKind, legend } from '../public/cell-view.js';
import { primaryMark } from '../public/hex-grid.js';
import { agentSummary, childrenMap, statusDot } from '../public/model.js';

function fixture(sessions, extra = {}) {
  const bead = { id: 'work', title: 'Build feature', kind: 'work', status: 'in_progress', ownerSessionId: 'builder', ...extra };
  const hive = { cells: { cell: {} }, beads: { work: bead }, edges: [] };
  const tile = { cellId: 'cell', x: 0, y: 0, layout: { groupHeads: [], parentHead: {}, halo: {}, rootId: 'root' } };
  return { bead, hive, render: () => beadTile({ hive, graph: { sessions } }, bead, tile, childrenMap(hive.beads)) };
}

const job = { sessionId: 'builder', name: 'Builder', status: 'idle', hasBackgroundShell: true };

test('an idle session with a background job has its own job dot', () => {
  const dot = (s) => statusDot({ sessions: [{ sessionId: 's', ...s }] }, 's');
  assert.equal(dot({ status: 'idle', hasBackgroundShell: true }), 'job');
  assert.equal(dot({ status: 'idle' }), 'idle');
  assert.equal(dot({ status: 'working', hasBackgroundShell: true }), 'working');
  assert.equal(dot({ status: 'needs-you', hasBackgroundShell: true }), 'needs');
  assert.equal(dot({ status: 'exited', hasBackgroundShell: true }), 'exited');
  assert.equal(dot({ status: 'idle', hasBackgroundShell: true, archived: true }), 'archived');
});

test('agent summary names a background job and counts it among several agents', () => {
  const one = agentSummary({ sessions: [job] }, ['builder']);
  assert.equal(one.state, 'job');
  assert.equal(one.text, 'Agent Builder: running a background job');
  const many = agentSummary({ sessions: [job, { sessionId: 'helper', name: 'Helper', status: 'idle' }] }, ['builder', 'helper']);
  assert.match(many.text, /^2 agents attached \(1 running a background job, 1 idle\)/);
  assert.equal(agentSummary({ sessions: [job, { sessionId: 'helper', status: 'working' }] }, ['builder', 'helper']).state, 'busy');
});

test('a claimed worker running a background job shows the calm job mark, not the idle arc', () => {
  const tile = fixture([job]).render();
  assert.equal(tile.mark?.kind, 'job');
  for (const text of [tile.title, tile.ariaLabel, tile.mark.title]) assert.match(text, /Running a background job/);
  assert.doesNotMatch(tile.ariaLabel, /agent idle/);
  assert.equal(fixture([{ ...job, hasBackgroundShell: false }]).render().mark?.kind, 'in-progress');
  const snapshot = fixture([job]); snapshot.hive.cells.cell.snapshot = {};
  assert.equal(snapshot.render().mark, null);
});

test('job sits at busy priority: below input, review and closure; above approval, waits and deferral', () => {
  const bead = { status: 'in_progress' };
  assert.equal(primaryKind(bead, [], ['job'], 0, 'job'), 'job');
  assert.equal(primaryKind(bead, [], ['job', 'working'], 0, 'job'), 'busy');
  assert.equal(primaryKind(bead, [], ['job', 'needs'], 0, 'job'), 'person');
  assert.equal(primaryKind(bead, [], ['job'], 1, 'job'), 'person');
  assert.equal(primaryKind({ status: 'closed', outcome: 'done' }, [], ['job'], 0, 'job'), 'done');
  assert.equal(primaryKind({ ...bead, reviewState: 'in_review' }, [], ['job'], 0, 'job'), 'review-pending');
  assert.equal(primaryKind({ ...bead, reviewState: 'approved' }, [], ['job'], 0, 'job'), 'job');
  assert.equal(primaryKind(bead, ['prereq'], ['job'], 0, 'job'), 'job');
  assert.equal(primaryKind({ status: 'deferred' }, [], ['job'], 0, 'job'), 'job');
});

test('job mark renders a distinct terminal glyph in the active colour without animation, with a Key entry', (t) => {
  const previousDocument = globalThis.document; const previousNode = globalThis.Node;
  class Element {
    constructor(text = '') { this.text = text; this.children = []; this.attrs = {}; this.dataset = {}; this.style = {}; }
    setAttribute(k, v) { this.attrs[k] = v; }
    append(child) { this.children.push(child); }
    addEventListener() {}
  }
  globalThis.Node = Element;
  globalThis.document = { createElement: () => new Element(), createElementNS: () => new Element(), createTextNode: (text) => new Element(text) };
  t.after(() => { globalThis.document = previousDocument; globalThis.Node = previousNode; });
  const words = (node) => node.text + node.children.map(words).join(' ');
  const shape = (node) => JSON.stringify({ a: Object.fromEntries(Object.entries(node.attrs).filter(([k]) => k !== 'class')), c: node.children.map(shape) });
  const jobMark = primaryMark('job', 'Running a background job');
  const busyMark = primaryMark('busy', 'An agent is working on it');
  assert.match(jobMark.attrs.class, /hive-pm-job/);
  assert.notEqual(shape(jobMark.children.at(-1)), shape(busyMark.children.at(-1)));
  assert.deepEqual(jobMark.children.at(-1).children.map(n => n.attrs.d || n.attrs.width), ['m7 11 2-2-2-2', 'M11 13h4', '18']);
  assert.match(words(legend()), /running a background job/i);
  const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  for (const part of ['bg', 'glyph']) assert.match(css, new RegExp(`\\.hive-pm-job \\.hive-pm-${part},\\n\\.hive-pm-busy \\.hive-pm-${part} \\{`));
  assert.doesNotMatch(css, /hive-pm-job[^{}]*\{[^}]*animation/);
});
