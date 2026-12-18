import test from 'node:test';
import assert from 'node:assert/strict';
import { beadTile, primaryKind, ciKind, legend } from '../public/cell-view.js';
import { primaryMark } from '../public/hex-grid.js';
import { childrenMap } from '../public/model.js';
import { installDom } from './helpers/dom.mjs';

const URL = 'https://github.com/example/repo/pull/42';
const HEAD = '0123456789abcdef0123456789abcdef01234567';

function tile({ wait, bead: patch = {}, sessions = [] } = {}) {
  const bead = { id: 'work', parentId: 'root', title: 'Ship change', kind: 'work', status: 'in_progress', reviewState: 'approved', ...patch };
  const cell = { id: 'cell', enabled: true, bindings: [], requests: {}, pullRequests: [], waits: wait ? [{ id: 'ciwait_1', beadId: 'work', cellId: 'cell', url: URL, headSha: HEAD, target: 'checks', createdAt: Date.now() - 12 * 60000, ...wait }] : [] };
  const hive = { cells: { cell }, beads: { root: { id: 'root', kind: 'goal', title: 'Goal' }, work: bead }, edges: [] };
  return beadTile({ hive, graph: { sessions } }, bead, { cellId: 'cell', x: 0, y: 0, layout: { groupHeads: [], parentHead: {}, halo: {}, rootId: 'root' } }, childrenMap(hive.beads));
}

const surfaces = t => [t.title, t.ariaLabel, t.mark.title, t.marks.find(m => m.kind === t.mark.kind).title];

test('a pending CI wait shows CI running in place of the approved rocket, naming PR, short head and start', () => {
  const t = tile({ wait: { state: 'pending' } });
  assert.equal(t.mark.kind, 'ci-running');
  assert.ok(!t.marks.some(m => m.kind === 'approved'));
  for (const words of surfaces(t)) assert.match(words, /CI running: PR #42, head 0123456, started 12m ago/);
});

test('a failed CI wait the worker has not acknowledged shows CI failed', () => {
  for (const outcome of ['failure', 'failed']) {
    const t = tile({ wait: { state: 'resolved', outcome, resolvedAt: Date.now() } });
    assert.equal(t.mark.kind, 'ci-failed', outcome);
    for (const words of surfaces(t)) assert.match(words, /CI failed: PR #42, head 0123456, started 12m ago/);
  }
});

test('a passed or acknowledged CI wait falls back to the existing mark', () => {
  for (const wait of [
    { state: 'resolved', outcome: 'success' }, { state: 'resolved', outcome: 'passed' },
    { state: 'resolved', outcome: 'failure', acknowledgedAt: Date.now() },
  ]) {
    const t = tile({ wait });
    assert.equal(t.mark.kind, 'approved', JSON.stringify(wait));
    assert.ok(!t.marks.some(m => m.kind.startsWith('ci-')));
    assert.doesNotMatch(t.ariaLabel, /CI (running|failed)/);
  }
  assert.equal(tile({ wait: { state: 'resolved', outcome: 'cancelled' } }).mark.kind, 'approved');
});

test('CI selection ranks with the other marks and shows alongside a higher-priority one', () => {
  const bead = { status: 'in_progress', reviewState: 'approved' };
  assert.equal(primaryKind(bead, [], [], 0, null, 0, 'ci-running'), 'ci-running');
  assert.equal(primaryKind(bead, [], ['working'], 0, null, 0, 'ci-running'), 'busy');
  assert.equal(primaryKind(bead, ['prereq'], [], 0, null, 0, 'ci-running'), 'ci-running');
  assert.equal(primaryKind(bead, [], ['working'], 0, null, 0, 'ci-failed'), 'ci-failed');
  assert.equal(primaryKind(bead, [], ['needs'], 0, null, 0, 'ci-failed'), 'person');
  assert.equal(primaryKind({ status: 'closed', outcome: 'done' }, [], [], 0, null, 0, 'ci-failed'), 'done');
  assert.equal(ciKind(null), null);
  const busy = tile({ wait: { state: 'pending' }, bead: { ownerSessionId: 'w' }, sessions: [{ sessionId: 'w', status: 'working' }] });
  assert.equal(busy.mark.kind, 'busy');
  assert.deepEqual(busy.marks.map(m => m.kind), ['busy', 'ci-running']);
  assert.match(busy.ariaLabel, /CI running: PR #42/);
  const closed = tile({ wait: { state: 'pending' }, bead: { status: 'closed', outcome: 'done' } });
  assert.equal(closed.mark.kind, 'done');
  assert.ok(!closed.marks.some(m => m.kind.startsWith('ci-')));
});

test('CI marks are filled discs and appear only in the live legend, under the colour scheme', t => {
  installDom(t);
  const text = node => node.textContent;
  for (const kind of ['ci-running', 'ci-failed']) {
    const mark = primaryMark(kind, kind);
    assert.ok(mark.querySelector('circle')?.getAttribute('class') === 'hive-pm-bg', kind);
  }
  const live = text(legend(false));
  const captured = text(legend(true));
  for (const key of [live, captured]) assert.match(key, /Green: running · Blue: queued · Red: blocked · Grey: nothing happening/);
  assert.match(live, /CI running on the PR/);
  assert.match(live, /CI failed: worker has not acknowledged it/);
  assert.doesNotMatch(captured, /CI running on the PR|CI failed/);
});
