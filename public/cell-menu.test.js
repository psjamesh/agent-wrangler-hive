import test from 'node:test';
import assert from 'node:assert/strict';
import { cellMenuEntries, cellSessions, roleLabel } from './cell-menu.js';

const graph = {
  sessions: [
    { sessionId: 'w1', name: 'Builder', status: 'working' },
    { sessionId: 'r1', name: 'Checker', status: 'idle' },
    { sessionId: 'h1', name: 'Helper one', status: 'idle', archived: true },
  ],
};
const cell = { bindings: [
  { beadId: 'b1', sessionId: 'w1', role: 'worker' },
  { beadId: 'b1', sessionId: 'r1', role: 'review' },
  { beadId: 'b1', sessionId: 'h1', role: 'helper' },
  { beadId: 'other', sessionId: 'x1', role: 'review' },
] };
const bead = { id: 'b1', kind: 'work', ownerSessionId: 'w1' };
const by = (entries, kind) => entries.filter(e => e.kind === kind);

test('one session item per bound session, owner first and once, labelled by role and name', () => {
  assert.deepEqual(cellSessions(cell, bead).map(s => s.sessionId), ['w1', 'r1', 'h1']);
  const sessions = by(cellMenuEntries({ graph, cell, bead }), 'session');
  assert.deepEqual(sessions.map(s => s.label), ['Open worker: Builder', 'Open reviewer: Checker', 'Open helper: Helper one']);
  assert.deepEqual(sessions.map(s => s.title), sessions.map(s => s.label));
  assert.equal(sessions[0].href, '#session=w1');
  assert.equal(sessions[0].disabled, false);
});

test('an archived or missing session is disabled with its reason and no link', () => {
  const entries = cellMenuEntries({ graph, cell: { bindings: [...cell.bindings, { beadId: 'b1', sessionId: 'gone1', role: 'helper' }] }, bead });
  const helper = entries.find(e => e.sessionId === 'h1');
  assert.equal(helper.disabled, true);
  assert.equal(helper.href, null);
  assert.equal(helper.reason, 'Session archived');
  assert.equal(entries.find(e => e.key === 'session:gone1').reason, 'Session not on the board');
});

test('session ids are encoded in the link', () => {
  const [entry] = cellMenuEntries({ graph: { sessions: [{ sessionId: 'a b' }] }, cell: {}, bead: { id: 'b', ownerSessionId: 'a b', kind: 'work' } });
  assert.equal(entry.href, '#session=a%20b');
});

test('View changes targets the worker and the cell\'s open PR', () => {
  const diff = by(cellMenuEntries({ graph, cell, bead, prs: [{ url: 'https://github.com/o/r/pull/7/files', state: 'OPEN' }] }), 'diff')[0];
  assert.equal(diff.sessionId, 'w1');
  assert.equal(diff.disabled, false);
  assert.equal(diff.prUrl, 'https://github.com/o/r/pull/7');
  assert.equal(diff.note, 'Opens on PR #7 if it is linked to the session, otherwise on uncommitted work.');
});

test('View changes without an open PR leaves the PR to the session\'s links', () => {
  const none = by(cellMenuEntries({ graph, cell, bead }), 'diff')[0];
  assert.equal(none.prUrl, null);
  assert.equal(none.note, 'Opens on the session\'s linked PR, otherwise on uncommitted work.');
  const merged = by(cellMenuEntries({ graph, cell, bead, prs: [{ url: 'https://github.com/o/r/pull/3', state: 'MERGED' }] }), 'diff')[0];
  assert.equal(merged.prUrl, null);
});

test('View changes picks the first open PR when the cell has several', () => {
  const prs = [
    { url: 'https://github.com/o/r/pull/3', state: 'MERGED' },
    { url: 'https://github.com/o/r/pull/9', state: 'OPEN' },
    { url: 'https://github.com/o/r/pull/11', state: 'OPEN' },
  ];
  assert.equal(by(cellMenuEntries({ graph, cell, bead, prs }), 'diff')[0].prUrl, 'https://github.com/o/r/pull/9');
});

test('View changes falls back to a bound worker, and is disabled without one', () => {
  const unowned = { ...bead, ownerSessionId: null };
  assert.equal(by(cellMenuEntries({ graph, cell, bead: unowned }), 'diff')[0].sessionId, 'w1');
  const lonely = by(cellMenuEntries({ graph, cell: { bindings: [] }, bead: unowned }), 'diff')[0];
  assert.equal(lonely.disabled, true);
  assert.equal(lonely.reason, 'No worker session on this cell');
  const archived = by(cellMenuEntries({ graph, cell: { bindings: [] }, bead: { ...bead, ownerSessionId: 'h1' } }), 'diff')[0];
  assert.equal(archived.disabled, true);
  assert.equal(archived.reason, 'Worker session archived');
  assert.equal(archived.sessionId, null);
});

test('PR items link to the PR files on GitHub, open PRs first, else the latest closed one', () => {
  const prs = [
    { url: 'https://github.com/O/R/pull/3', state: 'MERGED' },
    { url: 'https://github.com/o/r/pull/9', state: 'OPEN' },
    { url: 'https://github.com/o/r/pull/9#x', state: 'OPEN' },
    { url: 'javascript:alert(1)', state: 'OPEN' },
  ];
  const items = by(cellMenuEntries({ graph, cell, bead, prs }), 'pr');
  assert.deepEqual(items.map(i => [i.label, i.href]), [['Open PR #9 on GitHub', 'https://github.com/o/r/pull/9/files']]);
  const merged = by(cellMenuEntries({ graph, cell, bead, prs: prs.slice(0, 1) }), 'pr');
  assert.deepEqual(merged.map(i => [i.label, i.href]), [['Open PR #3 (merged) on GitHub', 'https://github.com/o/r/pull/3/files']]);
});

test('without a PR the GitHub item is disabled with a reason', () => {
  const [pr] = by(cellMenuEntries({ graph, cell, bead }), 'pr');
  assert.equal(pr.disabled, true);
  assert.equal(pr.reason, 'No PR linked to this cell');
});

test('clusters offer only their sessions', () => {
  const entries = cellMenuEntries({ graph, cell: { bindings: [{ beadId: 'ws', sessionId: 'r1', role: 'coordinator' }] }, bead: { id: 'ws', kind: 'workstream' } });
  assert.deepEqual(entries.map(e => e.label), ['Open coordinator: Checker']);
  assert.deepEqual(cellMenuEntries({ graph, cell: {}, bead: { id: 'ws', kind: 'workstream' } }), []);
});

test('role labels', () => {
  assert.equal(roleLabel('review'), 'Reviewer');
  assert.equal(roleLabel('observer'), 'Observer');
  assert.equal(roleLabel(''), 'Session');
});
