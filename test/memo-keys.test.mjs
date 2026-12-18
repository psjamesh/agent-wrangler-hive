import test from 'node:test';
import assert from 'node:assert/strict';
import { projectForGraph, compactForBoard, compactCell } from '../server/projection.js';
import { overlayDetail } from '../public/cell-detail.js';
import { conversationInputs, mapInputs } from '../public/view-inputs.js';
import { waitingGraphKey } from '../public/waiting-model.js';
import { digest } from '../public/input-digest.js';

const KEY_LENGTH = 16;
const body = (i) => `Message ${i}: ${'long body text '.repeat(140)}`;
const tid = (n) => `thr_${n.toString(16).padStart(12, '0')}`;
const REQUEST_TOPIC = 'thr_ffffffffffff';

function store(count) {
  const threadIds = Array.from({ length: Math.ceil(count / 40) }, (_, i) => tid(i));
  const conversation = Array.from({ length: count }, (_, i) => ({
    id: `m${i}`, threadId: threadIds[Math.floor(i / 40)], author: i % 7 ? 'session' : 'human', sessionId: 'worker', role: 'worker', text: body(i), at: i + 1,
    ...(i % 5 === 0 ? { ack: { required: true, rev: 1 } } : {}),
  }));
  conversation.push({ id: 'rmsg', threadId: REQUEST_TOPIC, author: 'session', sessionId: 'worker', requestId: 'r1', text: 'Decide', at: count + 1 });
  const requests = { r1: { id: 'r1', cellId: 'live', audience: 'human', state: 'open', createdAt: count + 1, title: 'Decide', body: 'Choose', threadId: REQUEST_TOPIC, messageId: 'rmsg', requesterSessionId: 'worker', contentRevision: 1, routeRevision: 1 } };
  const threads = Object.fromEntries([...threadIds, REQUEST_TOPIC].map((id, i) => [id, { id, title: `Topic ${id}`, createdAt: i, ...(id === REQUEST_TOPIC ? { origin: 'request', publicHistory: true } : {}) }]));
  const doc = { cells: { live: { id: 'live', taskId: 't1', enabled: true, rootBeadId: 'root', queenSessionId: 'q', position: { q: 0, r: 0 } } }, conversation: { live: conversation }, threads: { live: threads }, inbox: {}, bindings: {}, beadLayout: {}, arrangeAspect: {}, restoreNotices: {}, operations: {}, launches: {}, requests, archived: {} };
  const beads = { root: { id: 'root', title: 'Live', kind: 'goal', status: 'in_progress', summary: 'first' } };
  const runtime = { metadata: { read: () => doc, cells: () => Object.values(doc.cells) }, beads: { status: { state: 'ready' } }, paths: {} };
  const board = () => compactForBoard(projectForGraph({ runtime, snapshot: { graph: { beads, edges: [] } } }));
  return { doc, beads, board };
}

function view(f, { held = 'current', thread = null, search = '', uiVersion = 0, sessions = [] } = {}) {
  const { graph, details } = f.board();
  const detail = details.get('live');
  const got = held === 'current' ? detail : held === 'none' ? null : { ...held };
  const cell = overlayDetail(graph.cells.live, got);
  const hive = { ...graph, cells: { ...graph.cells, live: cell } };
  const ui = { openThread: () => thread, searchQuery: () => search, selectedBeadId: () => null, topicAboutFor: () => null, placements: () => [], hideDoneForHive: () => false, detachedRegions: () => new Set(), form: () => null, highlightedCell: () => null, showRetired: () => false };
  const ctx = { hive, graph: { sessions, tasks: { tasks: [], assignments: {} } }, ui, uiVersion, busy: () => false };
  return { cell, ctx, detail, key: () => conversationInputs(ctx, cell) };
}

test('the conversation key stays a few bytes and never reads messages, however large the hive', () => {
  const sizes = [50, 5000].map((count) => {
    const f = store(count);
    const v = view(f);
    assert.equal(v.cell.messages.length, count + 1);
    const reads = { messages: 0 };
    const guarded = new Proxy(v.cell, { get: (target, prop) => { if (prop === 'messages' || prop === 'requests') reads.messages += 1; return target[prop]; } });
    const key = conversationInputs(v.ctx, guarded);
    assert.equal(reads.messages, 0, 'the server keys stand in for messages and requests');
    return { key, bytes: JSON.stringify(v.detail.messages).length };
  });
  assert.ok(sizes[1].bytes > 10_000_000, `5,000 long messages make ${sizes[1].bytes} bytes`);
  for (const { key } of sizes) assert.equal(key.length, KEY_LENGTH);
});

test('a cell without server keys is digested in full to the same fixed size', () => {
  for (const count of [50, 5000]) {
    const f = store(count);
    const v = view(f);
    const { detailKey, conversationKey, ...bare } = v.cell;
    assert.ok(detailKey && conversationKey);
    const key = conversationInputs(v.ctx, bare);
    assert.equal(key.length, KEY_LENGTH);
    bare.messages = bare.messages.map((m, i) => i === count - 1 ? { ...m, text: `${m.text}!` } : m);
    assert.notEqual(conversationInputs(v.ctx, bare), key);
  }
});

test('every conversation change invalidates the key; unrelated activity keeps it', () => {
  const f = store(30);
  const base = view(f).key();
  const changed = (label, mutate, opts = {}) => {
    const g = store(30);
    mutate(g);
    assert.notEqual(view(g, opts).key(), base, label);
  };
  changed('new message', g => g.doc.conversation.live.push({ id: 'new', threadId: tid(0), author: 'session', sessionId: 'worker', text: 'hi', at: 999 }));
  changed('edited text', g => { g.doc.conversation.live[3].text = 'changed'; });
  changed('acknowledged', g => { g.doc.conversation.live[5].ack = { required: true, rev: 2, state: { kind: 'read' } }; });
  changed('human response', g => { g.doc.conversation.live[7].response = { required: true }; });
  changed('request answered', g => Object.assign(g.doc.requests.r1, { state: 'answered', answer: { author: 'human', text: 'Yes' }, contentRevision: 2 }));
  changed('topic renamed', g => { g.doc.threads.live[tid(0)].title = 'Renamed'; });
  changed('thread opened', () => {}, { thread: tid(0) });
  changed('search', () => {}, { search: 'needle' });
  changed('ui version', () => {}, { uiVersion: 1 });
  changed('session renamed', () => {}, { sessions: [{ sessionId: 'worker', name: 'Builder', status: 'idle' }] });

  const same = (label, mutate, opts = {}) => {
    const g = store(30);
    mutate(g);
    assert.equal(view(g, opts).key(), base, label);
  };
  same('rebuilt projection', () => {});
  same('bead summary', g => { g.beads.root.summary = 'second'; });
  same('unrelated cell field', g => { g.doc.cells.live.position = { q: 4, r: 1 }; });
});

test('the detail copy in view, its arrival and its loading state each change the key', () => {
  const f = store(30);
  const current = view(f);
  const loading = view(f, { held: 'none' });
  const stale = view(f, { held: { ...current.detail, key: 'older', messages: current.detail.messages.slice(0, 10) } });
  assert.equal(loading.cell.detailLoading, true);
  assert.equal(current.cell.detailShown, current.cell.detailKey);
  assert.equal(stale.cell.detailShown, 'older');
  assert.equal(new Set([current.key(), loading.key(), stale.key()]).size, 3);
});

test('the server conversation key follows topics and inboxes, not message bodies', () => {
  const cell = { id: 'c', messages: [{ id: 'm', threadId: 't', text: 'a' }], requests: {}, threads: [{ id: 't', title: 'T' }], threadsAfter: null, threadsTruncated: false, inbox: { human: { ids: [], count: 0 }, queen: { ids: [], count: 0 } }, requestCounts: { human: 0, queen: 0 }, bindings: [] };
  const key = (c) => compactCell(c).cell.conversationKey;
  const base = key(cell);
  assert.equal(key({ ...cell, messages: [{ id: 'm', threadId: 't', text: 'b' }] }), base);
  assert.equal(key({ ...cell, bindings: [{ sessionId: 's' }] }), base);
  assert.notEqual(key({ ...cell, threads: [{ id: 't', title: 'Renamed' }] }), base);
  assert.notEqual(key({ ...cell, threadsTruncated: true }), base);
  assert.notEqual(key({ ...cell, inbox: { ...cell.inbox, human: { ids: ['m'], count: 1 } } }), base);
  assert.notEqual(key({ ...cell, requestCounts: { human: 1, queen: 0 } }), base);
  assert.notEqual(compactCell({ ...cell, messages: [{ id: 'm', threadId: 't', text: 'b' }] }).cell.detailKey, compactCell(cell).cell.detailKey);
});

test('the map key is fixed size and ignores stateCheckedAt', () => {
  const f = store(30);
  const v = view(f);
  const key = mapInputs(v.ctx, v.cell);
  assert.equal(key.length, KEY_LENGTH);
  v.cell.bindings = [{ sessionId: 's', beadId: 'root', stateCheckedAt: 1 }];
  const bound = mapInputs(v.ctx, v.cell);
  assert.notEqual(bound, key);
  v.cell.bindings[0].stateCheckedAt = 2;
  assert.equal(mapInputs(v.ctx, v.cell), bound);
  assert.equal(mapInputs(v.ctx, null).length, KEY_LENGTH);
});

test('session activity alone leaves the waiting key, and so the board render, unchanged', () => {
  const session = { sessionId: 's', status: 'working', archived: false, waitingReason: null, dormant: false, exitOutput: null, lastActivity: 1, createdAt: 1, relaunchedAt: null };
  const key = (s) => waitingGraphKey({ sessions: [s], tasks: { assignments: { s: 't' } } });
  const base = key(session);
  assert.equal(key({ ...session, lastActivity: 2, createdAt: 2, relaunchedAt: 3 }), base);
  assert.equal(key({ ...session, exitOutput: 'x'.repeat(10) }), key({ ...session, exitOutput: 'other' }));
  for (const change of [{ status: 'needs-you' }, { waitingReason: 'Approve' }, { archived: true }, { dormant: true }, { exitOutput: 'bye' }]) assert.notEqual(key({ ...session, ...change }), base, JSON.stringify(change));
});

test('the digest separates structure as well as content', () => {
  assert.notEqual(digest(['ab', 'c']), digest(['a', 'bc']));
  assert.notEqual(digest([1, [2]]), digest([[1], 2]));
  assert.notEqual(digest({ a: 1 }), digest({ b: 1 }));
  assert.notEqual(digest(null), digest(undefined));
  assert.notEqual(digest('1'), digest(1));
  assert.notEqual(digest(new Set(['a'])), digest(new Set(['b'])));
  assert.equal(digest({ a: 1, b: undefined }), digest({ a: 1 }));
  assert.equal(digest({ a: 1, skip: 2 }, { skipKey: k => k === 'skip' }), digest({ a: 1 }, { skipKey: k => k === 'skip' }));
  assert.equal(digest(0.5), digest(0.5));
  assert.notEqual(digest(0.5), digest(0.25));
});
