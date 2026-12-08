import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pickupFixture } from './helpers/pickup.mjs';
import { createBeads, updateBead } from '../server/ops.js';
import { buildContext } from '../server/tools.js';
import { createExternalWatch, parseWatchUrl, watchUrlArg, ALERT_AFTER_FAILURES, MAX_CHECKS_PER_PASS, CHECK_CONCURRENCY, backoff } from '../server/external-watch.js';

const PR = 'https://github.com/example-org/example-repo/pull/12';
const ISSUE = 'https://github.com/example-org/example-repo/issues/34';

function fixture({ url = PR, holder = 'holder' } = {}) {
  const f = pickupFixture();
  f.advance(Date.now() - f.now());
  f.live.ext = { id: 'ext', title: 'Upstream change', description: '', acceptance_criteria: '', notes: 'Needs the upstream change.', status: 'open', updated_at: 'e1',
    metadata: { hive_kind: 'external', ...(url ? { hive_watch: url } : {}) }, dependencies: [{ issue_id: 'ext', depends_on_id: 'ws', type: 'parent-child' }] };
  f.live.a.dependencies.push({ issue_id: 'a', depends_on_id: 'ext', type: 'blocks' });
  if (holder) {
    f.live.a.assignee = `aw:${holder}`;
    f.live.a.status = 'in_progress';
    f.board.set(holder, { sessionId: holder, taskId: 'task', status: 'idle' });
  }
  const calls = [];
  f.reply = () => JSON.stringify({ state: 'OPEN', mergedAt: null, closedAt: null });
  f.gh = async args => { calls.push(args); return f.reply(args); };
  f.calls = calls;
  f.watch = createExternalWatch({ runtime: f.rt, host: f.host, gh: f.gh, now: f.now, setRepeat: () => null, clearRepeat: () => {} });
  f.pass = async () => { await f.rt.snapshots.refresh(); await f.watch.run(); };
  f.record = (id = 'ext') => f.doc().externalWatches?.[id];
  f.closure = (id = 'ext') => f.doc().externalClosures?.[id];
  return f;
}
const to = (f, id) => f.delivered.filter(m => m.id === id);
async function context(t, f, sid = 'queen') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'external-watch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  f.rt.paths = { root: dir };
  return buildContext(f.rt, f.host, f.actor(sid));
}

test('watch URLs must be github.com pull requests or issues and canonicalise', () => {
  assert.deepEqual(parseWatchUrl(`${PR}/`), { url: PR, kind: 'pr', repo: 'example-org/example-repo', number: 12 });
  assert.equal(parseWatchUrl(`${ISSUE}#issuecomment-1`).url, ISSUE);
  assert.equal(parseWatchUrl('https://www.github.com/example-org/example-repo/pull/12?x=1').url, PR);
  for (const bad of ['http://github.com/example-org/example-repo/pull/12', 'https://gitlab.com/example-org/example-repo/pull/12', 'https://github.com/example-org/example-repo/pull/0',
    'https://github.com/example-org/example-repo/commit/abc', 'https://github.com/example-org/example-repo', 'https://github.com/example-org/../pull/1', 'example-org/example-repo#12', 'https://github.com.evil.test/example-org/example-repo/pull/1']) {
    assert.equal(parseWatchUrl(bad), null, bad);
    assert.throws(() => watchUrlArg(bad, 'external'), /github\.com pull request or issue URL/);
  }
  assert.equal(watchUrlArg(undefined, 'work'), undefined);
  assert.equal(watchUrlArg('', 'work'), '');
  assert.throws(() => watchUrlArg(PR, 'work'), /only to kind "external"/);
});

test('hive_create_beads and hive_update_bead store a watch URL only on external cells', async () => {
  const f = fixture({ url: null });
  let created;
  f.rt.beads.createMany = async ({ nodes }) => { created = nodes; return { ids: { n0: 'new' } }; };
  await createBeads(f.rt, f.actor(), { beads: [{ title: 'Upstream fix lands', kind: 'external', parent: 'ws', watch_url: `${ISSUE}/` }] });
  assert.equal(created[0].watchUrl, ISSUE);
  await assert.rejects(createBeads(f.rt, f.actor(), { beads: [{ title: 'Build', parent: 'ws', watch_url: PR }] }), /only to kind "external"/);
  await assert.rejects(createBeads(f.rt, f.actor(), { beads: [{ title: 'Upstream', kind: 'external', parent: 'ws', watch_url: 'https://example.test/pull/1' }] }), /watch_url/);
  await updateBead(f.rt, f.actor(), { bead_id: 'ext', watch_url: PR });
  assert.equal(f.live.ext.metadata.hive_watch, PR);
  await f.rt.snapshots.refresh();
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'a', watch_url: PR }), /only to kind "external"/);
  await assert.rejects(updateBead(f.rt, f.actor(), { bead_id: 'ext', kind: 'work' }), /Clear it with watch_url/);
  await updateBead(f.rt, f.actor(), { bead_id: 'ext', watch_url: '' });
  assert.equal(f.live.ext.metadata.hive_watch, '');
});

test('a merged pull request closes the external cell with evidence and tells the queen and each waiting holder', async () => {
  const f = fixture();
  await f.pass();
  assert.deepEqual(f.calls[0], ['pr', 'view', PR, '--json', 'state,mergedAt,closedAt']);
  assert.equal(f.live.ext.status, 'open');
  assert.equal(f.delivered.length, 0);
  f.reply = () => JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-08T08:00:00Z', closedAt: '2026-12-08T08:00:00Z' });
  await f.pass();
  assert.equal(f.live.ext.status, 'closed');
  assert.equal(f.live.ext.metadata.hive_outcome, 'done');
  assert.match(f.live.ext.close_reason, /^done: Watched pull request merged/);
  const evidence = f.live.ext.metadata.hive_evidence.at(-1);
  assert.equal(evidence.kind, 'external-merged');
  assert.equal(evidence.url, PR);
  assert.match(evidence.detail, /Merged at 2026-12-08T08:00:00Z/);
  assert.match(f.live.ext.notes, /Needs the upstream change\.\n\nClosed automatically by Hive/);
  const op = Object.values(f.doc().operations).find(o => o.kind === 'finish');
  assert.equal(op.state, 'applied');
  assert.deepEqual(op.intent, { beadId: 'ext', outcome: 'done' });
  const [queen] = to(f, 'queen');
  assert.match(queen.message, /ext "Upstream change".*closed automatically.*example-repo\/pull\/12 was merged at 2026-12-08T08:00:00Z/s);
  assert.match(queen.message, /It unblocked:\n- a "a".*now ready to continue; holder holder/);
  const [holder] = to(f, 'holder');
  assert.match(holder.message, /prerequisite of your cell a is met.*a has no other open prerequisites/s);
  assert.equal(f.delivered.length, 2);
  const closure = f.closure();
  assert.equal(closure.state, 'closed');
  assert.equal(closure.notices.queen.state, 'delivered');
  assert.equal(closure.notices.holder.state, 'delivered');
});

test('the auto-closure is recorded in hive_context for a replaced queen', async t => {
  const f = fixture();
  f.reply = () => JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-08T08:00:00Z', closedAt: '2026-12-08T08:00:00Z' });
  await f.pass();
  f.doc().cells.cell.queenSessionId = 'queen-2';
  f.board.set('queen-2', { sessionId: 'queen-2', taskId: 'task', status: 'idle' });
  const ctx = await context(t, f, 'queen-2');
  const [entry] = ctx.attention.external_watches;
  assert.equal(entry.kind, 'closed');
  assert.equal(entry.bead_id, 'ext');
  assert.equal(entry.url, PR);
  assert.equal(entry.event_at, '2026-12-08T08:00:00Z');
  assert.deepEqual(entry.dependents.map(d => [d.bead_id, d.ready]), [['a', true]]);
  assert.equal(entry.notices.queen.state, 'delivered');
  await f.pass();
  assert.equal(to(f, 'queen-2').length, 0);
});

test('the queen is read when the cell closes, not when the watch was set', async () => {
  const f = fixture();
  await f.pass();
  f.doc().cells.cell.queenSessionId = 'queen-2';
  f.board.set('queen-2', { sessionId: 'queen-2', taskId: 'task', status: 'idle' });
  f.reply = () => JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-08T08:00:00Z', closedAt: null });
  await f.pass();
  assert.equal(to(f, 'queen').length, 0);
  assert.equal(to(f, 'queen-2').length, 1);
});

test('a dependent with other open prerequisites is reported as still waiting', async () => {
  const f = fixture();
  f.live.a.dependencies.push({ issue_id: 'a', depends_on_id: 'b', type: 'blocks' });
  f.reply = () => JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-08T08:00:00Z', closedAt: null });
  await f.pass();
  assert.match(to(f, 'queen')[0].message, /a "a".*still waiting on b/);
  assert.match(to(f, 'holder')[0].message, /a still waits on b/);
});

test('a closed issue closes the cell and an unclaimed dependent only tells the queen', async () => {
  const f = fixture({ url: ISSUE, holder: null });
  f.reply = () => JSON.stringify({ state: 'CLOSED', closedAt: '2026-12-08T09:00:00Z', stateReason: 'NOT_PLANNED' });
  await f.pass();
  assert.deepEqual(f.calls[0], ['issue', 'view', ISSUE, '--json', 'state,closedAt,stateReason']);
  assert.equal(f.live.ext.status, 'closed');
  assert.equal(f.live.ext.metadata.hive_evidence.at(-1).kind, 'external-closed');
  assert.deepEqual(f.delivered.map(m => m.id), ['queen']);
  assert.match(f.delivered[0].message, /issues\/34 was closed as not planned at 2026-12-08T09:00:00Z.*unclaimed/s);
  assert.match(f.live.ext.metadata.hive_evidence.at(-1).detail, /Closed as not planned at/);
});

test('a pull request closed without merging alerts the queen once and leaves the cell open', async t => {
  const f = fixture();
  f.reply = () => JSON.stringify({ state: 'CLOSED', mergedAt: null, closedAt: '2026-12-08T10:00:00Z' });
  await f.pass();
  await f.pass();
  await f.pass();
  assert.equal(f.live.ext.status, 'open');
  assert.equal(f.delivered.length, 1);
  assert.equal(f.delivered[0].id, 'queen');
  assert.match(f.delivered[0].message, /closed without merging at 2026-12-08T10:00:00Z.*stays open/s);
  const ctx = await context(t, f);
  assert.equal(ctx.attention.external_watches[0].kind, 'closed_unmerged');
  f.reply = () => JSON.stringify({ state: 'OPEN', mergedAt: null, closedAt: null });
  await f.pass();
  f.reply = () => JSON.stringify({ state: 'CLOSED', mergedAt: null, closedAt: '2026-12-08T11:00:00Z' });
  await f.pass();
  assert.equal(f.delivered.length, 2, 'a reopened and closed-again pull request alerts again');
});

test('gh errors back off per URL and alert the queen once until a check succeeds', async t => {
  const f = fixture();
  f.reply = () => { throw Object.assign(new Error('Command failed'), { stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 12.' }); };
  const attempts = () => f.calls.length;
  await f.pass();
  assert.equal(attempts(), 1);
  assert.equal(f.record().failures, 1);
  assert.equal(f.record().retryAt, f.now() + backoff(1));
  await f.pass();
  assert.equal(attempts(), 1, 'backoff skips the URL until it is due');
  for (let i = 2; i <= ALERT_AFTER_FAILURES + 2; i++) {
    f.advance(backoff(i - 1));
    await f.pass();
    assert.equal(attempts(), i);
  }
  assert.ok(backoff(10) <= 3600000);
  const alerts = to(f, 'queen');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /cannot check the watched URL.*ext "Upstream change".*Could not resolve/s);
  const ctx = await context(t, f);
  assert.equal(ctx.attention.external_watches.find(e => e.kind === 'check_failing').bead_id, 'ext');
  assert.equal(ctx.beads.find(b => b.bead_id === 'ext').watch.failures, ALERT_AFTER_FAILURES + 2);
  f.reply = () => JSON.stringify({ state: 'OPEN', mergedAt: null, closedAt: null });
  f.advance(backoff(10));
  await f.pass();
  assert.equal(f.record().failures, 0);
  f.reply = () => { throw new Error('boom'); };
  for (let i = 0; i < ALERT_AFTER_FAILURES; i++) { f.advance(backoff(10)); await f.pass(); }
  assert.equal(to(f, 'queen').length, 2, 'a new failure episode alerts again');
});

test('a gh-wide outage is one episode with one alert per queen', async t => {
  const f = fixture();
  f.live.ext2 = { ...structuredClone(f.live.ext), id: 'ext2', metadata: { hive_kind: 'external', hive_watch: ISSUE }, dependencies: [{ issue_id: 'ext2', depends_on_id: 'ws', type: 'parent-child' }] };
  f.reply = () => { throw Object.assign(new Error('Command failed'), { stderr: 'To get started with GitHub CLI, please run: gh auth login' }); };
  for (let i = 0; i < ALERT_AFTER_FAILURES + 2; i++) { f.advance(backoff(10)); await f.pass(); }
  assert.ok(f.doc().externalWatchGh.failures >= ALERT_AFTER_FAILURES);
  const alerts = to(f, 'queen');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /cannot run gh.*gh auth login/s);
  assert.match(alerts[0].message, /- ext "/);
  assert.match(alerts[0].message, /- ext2 "/);
  const ctx = await context(t, f);
  assert.ok(ctx.attention.external_watches.some(e => e.kind === 'gh_unavailable'));
  const before = f.calls.length;
  await f.pass();
  assert.equal(f.calls.length, before, 'checks wait for the outage backoff');
});

test('checks are bounded per pass and run with limited concurrency', async () => {
  const f = fixture();
  for (let i = 0; i < MAX_CHECKS_PER_PASS + 5; i++) {
    f.live[`x${i}`] = { id: `x${i}`, title: `x${i}`, status: 'open', updated_at: 'x', metadata: { hive_kind: 'external', hive_watch: `https://github.com/example-org/example-repo/pull/${100 + i}` }, dependencies: [{ issue_id: `x${i}`, depends_on_id: 'ws', type: 'parent-child' }] };
  }
  let inFlight = 0, peak = 0;
  f.reply = async () => { inFlight++; peak = Math.max(peak, inFlight); await new Promise(r => setImmediate(r)); inFlight--; return JSON.stringify({ state: 'OPEN' }); };
  await f.pass();
  assert.equal(f.calls.length, MAX_CHECKS_PER_PASS);
  assert.ok(peak <= CHECK_CONCURRENCY && peak > 1, `peak ${peak}`);
  await f.pass();
  const seen = new Set(f.calls.map(c => c[2]));
  assert.equal(seen.size, MAX_CHECKS_PER_PASS + 6, 'the next pass continues where the last stopped');
});

test('disabled hives, snapshots, closed and non-external cells are not checked', async () => {
  const f = fixture();
  f.doc().cells.cell.enabled = false;
  await f.pass();
  f.doc().cells.cell.enabled = true;
  f.doc().cells.cell.snapshot = true;
  await f.pass();
  delete f.doc().cells.cell.snapshot;
  f.live.ext.metadata.hive_kind = 'work';
  await f.pass();
  f.live.ext.metadata.hive_kind = 'external';
  f.live.ext.status = 'closed';
  await f.pass();
  assert.equal(f.calls.length, 0);
  assert.equal(f.delivered.length, 0);
});

test('closing is idempotent across passes and a restarted watcher', async () => {
  const f = fixture();
  f.reply = () => JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-08T08:00:00Z', closedAt: null });
  await f.pass();
  await f.pass();
  const restarted = createExternalWatch({ runtime: f.rt, host: f.host, gh: f.gh, now: f.now, setRepeat: () => null, clearRepeat: () => {} });
  await f.rt.snapshots.refresh();
  await restarted.run();
  assert.equal(f.calls.length, 1);
  assert.equal(Object.values(f.doc().operations).filter(o => o.kind === 'finish').length, 1);
  assert.equal(f.delivered.length, 2);
});

test('a notice interrupted by a restart is not resent, and a failed one is retried', async () => {
  const f = fixture();
  let mode = 'error';
  f.host.deliver = async (id, message) => { f.delivered.push({ id, message }); return id === 'holder' && mode === 'error' ? { mode: 'error', error: 'not reachable' } : { mode: 'live' }; };
  f.reply = () => JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-08T08:00:00Z', closedAt: null });
  await f.pass();
  assert.equal(f.closure().notices.holder.state, 'failed');
  mode = 'ok';
  await f.pass();
  assert.equal(f.closure().notices.holder.state, 'delivered');
  assert.equal(to(f, 'holder').length, 2);
  assert.equal(to(f, 'queen').length, 1);
  f.rt.metadata.mutate(d => { d.externalClosures.ext.notices.queen = { state: 'sending', at: 1, attempts: 1 }; });
  const restarted = createExternalWatch({ runtime: f.rt, host: f.host, gh: f.gh, now: f.now, setRepeat: () => null, clearRepeat: () => {} });
  await restarted.run();
  assert.equal(f.closure().notices.queen.state, 'uncertain');
  assert.equal(to(f, 'queen').length, 1);
});

test('a met watch whose cell waits on open prerequisites stays open and is shown to the queen', async t => {
  const f = fixture();
  f.live.ext.dependencies.push({ issue_id: 'ext', depends_on_id: 'b', type: 'blocks' });
  f.reply = () => JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-08T08:00:00Z', closedAt: null });
  await f.pass();
  assert.equal(f.live.ext.status, 'open');
  const ctx = await context(t, f);
  assert.equal(ctx.attention.external_watches.find(e => e.kind === 'cannot_close').bead_id, 'ext');
  f.live.b.status = 'closed';
  await f.pass();
  assert.equal(f.live.ext.status, 'closed');
});

test('a changed watch URL starts afresh and the cell is closed only for its current URL', async () => {
  const f = fixture();
  f.reply = () => { throw new Error('boom'); };
  await f.pass();
  assert.equal(f.record().failures, 1);
  await updateBead(f.rt, f.actor(), { bead_id: 'ext', watch_url: ISSUE });
  f.reply = () => JSON.stringify({ state: 'OPEN' });
  await f.pass();
  assert.equal(f.record().url, ISSUE);
  assert.equal(f.record().failures, 0);
  assert.equal(f.calls.at(-1)[2], ISSUE);
  f.reply = () => JSON.stringify({ state: 'CLOSED', closedAt: '2026-12-08T09:00:00Z' });
  const show = f.rt.beads.show;
  f.rt.beads.show = async id => { const raw = await show(id); if (id === 'ext') raw.metadata.hive_watch = PR; return raw; };
  await f.pass();
  assert.equal(f.live.ext.status, 'open', 'a URL changed during the check is not closed on the old observation');
});

test('an uncertain close owes its notices once the store shows the cell closed', async () => {
  const f = fixture();
  const close = f.rt.beads.close;
  f.rt.beads.close = async () => { throw Object.assign(new Error('bd timed out'), { code: 'uncertain' }); };
  f.reply = () => JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-08T08:00:00Z', closedAt: null });
  await f.pass();
  assert.equal(f.closure().state, 'uncertain');
  assert.equal(f.delivered.length, 0);
  await f.pass();
  assert.equal(f.calls.length, 1, 'an unsettled close is not checked or closed again');
  f.rt.beads.close = close;
  await close('ext', 'done: Watched pull request merged', 'hive');
  f.live.ext.metadata.hive_outcome = 'done';
  f.rt.metadata.mutate(d => { for (const op of Object.values(d.operations)) op.state = 'applied'; });
  await f.pass();
  assert.equal(f.closure().state, 'closed');
  assert.deepEqual(f.delivered.map(m => m.id).sort(), ['holder', 'queen']);
});

for (const [name, change] of [
  ['the hive is turned off', f => { f.doc().cells.cell.enabled = false; }],
  ['the hive becomes a snapshot', f => { f.doc().cells.cell.snapshot = true; }],
  ['the cell moves out of the hive', f => { f.live.ext.dependencies[0].depends_on_id = 'elsewhere'; }],
  ['the watch URL changes', f => { f.live.ext.metadata.hive_watch = ISSUE; }],
  ['the cell stops being external', f => { f.live.ext.metadata.hive_kind = 'work'; }],
]) {
  test(`an observation in flight is dropped when ${name}`, async () => {
    const f = fixture();
    f.reply = () => { change(f); return JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-08T08:00:00Z', closedAt: null }); };
    await f.pass();
    assert.equal(f.live.ext.status, 'open');
    assert.equal(f.delivered.length, 0);
    assert.equal(f.closure(), undefined);
  });
}

test('a reopened auto-closed cell is not closed again for the same URL, and a new URL is watched afresh', async t => {
  const f = fixture();
  f.reply = () => JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-08T08:00:00Z', closedAt: null });
  await f.pass();
  assert.equal(f.delivered.length, 2);
  f.live.ext.status = 'open';
  f.advance(8 * 86400000);
  await f.pass();
  await f.pass();
  assert.equal(f.live.ext.status, 'open');
  assert.equal(f.calls.length, 1);
  assert.equal(f.delivered.length, 2);
  const reopened = (await context(t, f)).attention.external_watches.find(e => e.kind === 'reopened');
  assert.equal(reopened.url, PR);
  f.live.ext.metadata.hive_watch = ISSUE;
  f.reply = () => { throw new Error('not found'); };
  for (let i = 0; i < ALERT_AFTER_FAILURES; i++) { f.advance(backoff(10)); await f.pass(); }
  assert.equal(f.record().url, ISSUE);
  assert.equal(f.record().failures, ALERT_AFTER_FAILURES);
  const before = f.calls.length;
  await f.pass();
  assert.equal(f.calls.length, before, 'backoff applies to the new URL');
  assert.match(to(f, 'queen').at(-1).message, /cannot check the watched URL.*issues\/34/s);
  const ctx = await context(t, f);
  assert.equal(ctx.attention.external_watches.find(e => e.kind === 'check_failing').url, ISSUE);
  assert.equal(ctx.beads.find(b => b.bead_id === 'ext').watch.failures, ALERT_AFTER_FAILURES);
});

test('a failure alert that definitely failed is retried, but not after it was delivered or uncertain', async () => {
  const f = fixture();
  let mode = 'error';
  f.host.deliver = async (id, message) => { f.delivered.push({ id, message }); return mode === 'error' ? { mode: 'error', error: 'temporary failure' } : mode === 'unknown' ? { mode: 'error', outcome: 'unknown' } : { mode: 'live' }; };
  f.reply = () => { throw new Error('not found'); };
  for (let i = 0; i < ALERT_AFTER_FAILURES; i++) { f.advance(backoff(10)); await f.pass(); }
  assert.equal(f.delivered.length, 1);
  mode = 'ok';
  f.advance(backoff(10)); await f.pass();
  assert.equal(f.delivered.length, 2);
  f.advance(backoff(10)); await f.pass();
  assert.equal(f.delivered.length, 2);
  assert.equal(f.record().failureAlert.notices.queen.state, 'delivered');
  f.reply = () => JSON.stringify({ state: 'OPEN' });
  f.advance(backoff(10)); await f.pass();
  f.reply = () => { throw new Error('not found'); };
  mode = 'unknown';
  for (let i = 0; i < ALERT_AFTER_FAILURES + 2; i++) { f.advance(backoff(10)); await f.pass(); }
  assert.equal(f.delivered.length, 3);
  assert.equal(f.record().failureAlert.notices.queen.state, 'uncertain');
});

test('a gh-wide alert that definitely failed is retried a bounded number of times', async () => {
  const f = fixture();
  f.host.deliver = async (id, message) => { f.delivered.push({ id, message }); return { mode: 'error', error: 'temporary failure' }; };
  f.reply = () => { throw Object.assign(new Error('Command failed'), { code: 'ENOENT' }); };
  for (let i = 0; i < ALERT_AFTER_FAILURES + 6; i++) { f.advance(backoff(10)); await f.pass(); }
  assert.equal(f.delivered.length, 3);
  assert.equal(f.doc().externalWatchGh.alert.notices.queen.attempts, 3);
});

for (const [name, failure] of [['refused', { code: 'conflict' }], ['interrupted', { code: 'uncertain' }]]) {
  test(`a close ${name} after its evidence was recorded is retried once settled, not treated as a reopen`, async t => {
    const f = fixture();
    const close = f.rt.beads.close;
    f.rt.beads.close = async () => { throw Object.assign(new Error(`close ${name}`), failure); };
    f.reply = () => JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-08T08:00:00Z', closedAt: null });
    await f.pass();
    assert.equal(f.live.ext.status, 'open');
    assert.equal(f.live.ext.metadata.hive_evidence.at(-1).kind, 'external-merged');
    assert.equal(f.delivered.length, 0);
    assert.ok(!(await context(t, f)).attention.external_watches.some(e => e.kind === 'reopened'));
    await f.pass();
    assert.equal(f.live.ext.status, 'open', 'nothing retries while the finish is unsettled');
    f.rt.metadata.mutate(d => { for (const op of Object.values(d.operations)) op.state = 'error'; });
    f.rt.beads.close = close;
    await f.pass();
    assert.equal(f.live.ext.status, 'closed');
    assert.equal(f.live.ext.metadata.hive_evidence.filter(e => e.kind === 'external-merged').length, 1);
    assert.equal(f.live.ext.notes.match(/Closed automatically by Hive/g).length, 1);
    assert.deepEqual(f.delivered.map(m => m.id).sort(), ['holder', 'queen']);
  });
}
