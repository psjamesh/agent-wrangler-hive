import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MetadataStore } from './metadata-store.js';
import { autoTitle, recordHumanInput, retitleBacklog, retitleLinkTopics, topicsToRetitle, updateThread } from './conversation.js';

const SLACK = 'https://example.slack.com/archives/C0000000000/p1700000000000000';
const JIRA = 'https://example.atlassian.net/browse/ABC-123';
const PR = 'https://github.com/octo/my_repo/pull/61';

test('a line that is only a link is skipped for the first line that says something', () => {
  assert.equal(autoTitle(`${SLACK}\n\nDid I do what I said I was going to do?`), 'Did I do what I said I was going to do?');
  assert.equal(autoTitle(`<${JIRA}>\n[${PR}](${PR})\nCheck the release notes`), 'Check the release notes');
  assert.equal(autoTitle(`- ${SLACK} ${JIRA}\n## Why did this fail?`), 'Why did this fail?');
});

test('links are taken out of a line that also has text', () => {
  assert.equal(autoTitle(`Look at ${PR}: is it broken?`), 'Look at: is it broken?');
  assert.equal(autoTitle(`${SLACK} what did they decide?`), 'what did they decide?');
  assert.equal(autoTitle(`see (${JIRA}) for **context**`), 'see for context');
  assert.equal(autoTitle(`<${PR}|the PR> needs review`), 'the PR needs review');
  assert.equal(autoTitle(`[Fix the login bug](${PR})`), 'Fix the login bug');
  assert.equal(autoTitle(`[Fix the login bug](${PR} "PR details")`), 'Fix the login bug');
  assert.equal(autoTitle(`[${PR}](${PR} 'PR details')\nWhy did this fail?`), 'Why did this fail?');
  assert.equal(autoTitle('[Docs](https://en.wikipedia.org/wiki/Function_(mathematics)) are wrong'), 'Docs are wrong');
  assert.equal(autoTitle('[](https://example.com/a_(b)_c (title))'), 'Link: example.com');
});

test('a message of only links is named after where its first link points', () => {
  assert.equal(autoTitle(SLACK), 'Slack message');
  assert.equal(autoTitle(`  <${SLACK}>\n\n${PR}`), 'Slack message');
  assert.equal(autoTitle(JIRA), 'Jira ABC-123');
  assert.equal(autoTitle('https://example.atlassian.net/browse/abc-9.'), 'Jira ABC-9');
  assert.equal(autoTitle(PR), 'GitHub PR octo/my_repo#61');
  assert.equal(autoTitle('https://github.com/octo/repo/issues/7'), 'GitHub issue octo/repo#7');
  assert.equal(autoTitle('https://www.example.org/some/page?x=1'), 'Link: example.org');
  assert.equal(autoTitle(`[${PR}](${PR})`), 'GitHub PR octo/my_repo#61');
});

test('titles without links are unchanged and long titles are clipped', () => {
  assert.equal(autoTitle('**Title** _here_'), 'Title here');
  assert.equal(autoTitle(''), 'Message');
  assert.equal(autoTitle('x'.repeat(200)).length, 80);
  assert.equal(autoTitle(`${PR} ${'word '.repeat(40)}`).length, 80);
});

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-title-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const metadata = new MetadataStore({ file: path.join(root, 'metadata.json') });
  const cells = ['cell_a', 'cell_b'].map((id) => ({ id, enabled: true, queenSessionId: '11111111-1111-4111-8111-111111111111' }));
  metadata.mutate((d) => { for (const c of cells) d.cells[c.id] = c; });
  const rt = { host: { tasks: { forSession: () => null } }, pendingParticipants: new Map(), paths: { root }, metadata, changed() {}, snapshots: { graph: { beads: {} } } };
  return { rt, metadata };
}

async function topic(f, cellId, text, set = {}) {
  const m = await recordHumanInput(f.rt, { cellId, text });
  f.metadata.mutate((d) => { Object.assign(d.threads[cellId][m.threadId], set); });
  return m.threadId;
}

const titleOf = (f, cellId, id) => f.metadata.read().threads[cellId][id];

test('existing link-named topics Hive titled are renamed once; human and agent titles are kept', async (t) => {
  const f = await fixture(t);
  const hive = await topic(f, 'cell_a', `${SLACK}\n\nDid I do what I said?`, { title: SLACK });
  const jira = await topic(f, 'cell_b', JIRA, { title: JIRA });
  const human = await topic(f, 'cell_a', `${SLACK}\n\nHuman named`, { title: SLACK, titleBy: 'human' });
  const agent = await topic(f, 'cell_a', `${SLACK}\n\nAgent named`, { title: SLACK, titleBy: '22222222-2222-4222-8222-222222222222' });
  const plain = await topic(f, 'cell_b', 'An ordinary topic');
  const pruned = await topic(f, 'cell_b', 'Kept text', { title: PR, earlierRemoved: true });

  assert.equal(retitleLinkTopics(f.rt), 3);
  assert.deepEqual(titleOf(f, 'cell_a', hive), { ...titleOf(f, 'cell_a', hive), title: 'Did I do what I said?', titleBy: 'hive' });
  assert.equal(titleOf(f, 'cell_b', jira).title, 'Jira ABC-123');
  assert.equal(titleOf(f, 'cell_b', pruned).title, 'GitHub PR octo/my_repo#61');
  assert.deepEqual([titleOf(f, 'cell_a', human).title, titleOf(f, 'cell_a', human).titleBy], [SLACK, 'human']);
  assert.equal(titleOf(f, 'cell_a', agent).title, SLACK);
  assert.equal(titleOf(f, 'cell_b', plain).title, 'An ordinary topic');

  const before = JSON.stringify(f.metadata.read());
  assert.equal(retitleLinkTopics(f.rt), 0);
  assert.equal(JSON.stringify(f.metadata.read()), before);
});

const QUEEN = '11111111-1111-4111-8111-111111111111';
const HELPER = '33333333-3333-4333-8333-333333333333';
const AGENT = '22222222-2222-4222-8222-222222222222';

function answer(f, cellId, threadId) {
  f.metadata.mutate((d) => {
    for (const m of d.conversation[cellId]) if (m.threadId === threadId && m.author === 'human') m.response.answers.push({ messageId: 'msg_answer', sessionId: QUEEN, at: 1 });
  });
}

function actor(f, cellId, sessionId, role) {
  const cell = f.metadata.read().cells[cellId];
  return { sessionId, cell, role, cells: [{ cell, role }] };
}

test('the queen is shown only Hive-named topics still awaiting its answer', async (t) => {
  const f = await fixture(t);
  const linked = await topic(f, 'cell_a', `${SLACK}\n\nDid I do what I said I was going to do?`);
  const answered = await topic(f, 'cell_a', 'Already answered');
  const named = await recordHumanInput(f.rt, { cellId: 'cell_a', text: 'Body', newThread: { title: 'Named by the human' } });
  const scheduled = await topic(f, 'cell_a', 'Scheduled check', { origin: 'schedule' });
  const other = await topic(f, 'cell_b', 'Another hive');
  answer(f, 'cell_a', answered);

  const waiting = f.metadata.read().conversation.cell_a.find((m) => m.threadId === linked);
  assert.deepEqual(topicsToRetitle(f.metadata.read(), 'cell_a'), [{ thread_id: linked, title: 'Did I do what I said I was going to do?', message_id: waiting.id, first_message: `${SLACK} Did I do what I said I was going to do?` }]);
  assert.ok(![answered, named.threadId, scheduled, other].some((id) => topicsToRetitle(f.metadata.read(), 'cell_a').some((x) => x.thread_id === id)));

  answer(f, 'cell_a', linked);
  assert.deepEqual(topicsToRetitle(f.metadata.read(), 'cell_a'), []);
});

test('a renamed topic leaves the queen list', async (t) => {
  const f = await fixture(t);
  const id = await topic(f, 'cell_a', 'Unanswered');
  updateThread(f.rt, actor(f, 'cell_a', QUEEN, 'queen'), { thread_id: id, title: 'Release checklist review' });
  assert.deepEqual(topicsToRetitle(f.metadata.read(), 'cell_a'), []);
  assert.equal(titleOf(f, 'cell_a', id).titleBy, QUEEN);
});

test('the backlog lists answered Hive-named topics, newest first, bounded', async (t) => {
  const f = await fixture(t);
  const ids = [];
  for (let i = 0; i < 52; i++) {
    const id = await topic(f, 'cell_a', `Topic ${i} ${'x'.repeat(300)}`, { lastAt: 1000 + i });
    f.metadata.mutate((d) => { for (const m of d.conversation.cell_a) if (m.threadId === id) m.at = 1000 + i; });
    answer(f, 'cell_a', id);
    ids.push(id);
  }
  const waiting = await topic(f, 'cell_a', 'Still waiting', { lastAt: 5000 });
  const backlog = retitleBacklog(f.rt, actor(f, 'cell_a', HELPER, 'worker'));
  assert.equal(backlog.total, 52);
  assert.deepEqual(backlog.topics.map((x) => x.thread_id), ids.slice(2).reverse());
  assert.ok(!backlog.topics.some((x) => x.thread_id === waiting));
  assert.ok(backlog.topics.every((x) => x.first_message.length <= 160));
});

test('a helper renames a Hive-named topic, title only', async (t) => {
  const f = await fixture(t);
  const id = await topic(f, 'cell_a', `${SLACK}\n\nDid I do what I said?`);
  answer(f, 'cell_a', id);
  const helper = actor(f, 'cell_a', HELPER, 'worker');
  assert.deepEqual(retitleBacklog(f.rt, helper).topics.map((x) => x.thread_id), [id]);

  assert.deepEqual(updateThread(f.rt, helper, { thread_id: id, title: 'Follow-up on the release promise' }), { thread_id: id, title: 'Follow-up on the release promise', bead_id: null });
  assert.equal(titleOf(f, 'cell_a', id).titleBy, HELPER);
  assert.deepEqual(retitleBacklog(f.rt, helper), { total: 0, topics: [] });
  assert.throws(() => updateThread(f.rt, helper, { thread_id: id, title: 'Again' }), /automatic name/);
});

test('a helper cannot rename human- or agent-named topics, schedule topics, or move a topic', async (t) => {
  const f = await fixture(t);
  const helper = actor(f, 'cell_a', HELPER, 'worker');
  const human = await topic(f, 'cell_a', 'Human named', { titleBy: 'human' });
  const agent = await topic(f, 'cell_a', 'Agent named', { titleBy: AGENT });
  const scheduled = await topic(f, 'cell_a', 'Scheduled check', { origin: 'schedule' });
  const hive = await topic(f, 'cell_a', 'Hive named');
  const before = JSON.stringify(f.metadata.read().threads);

  assert.throws(() => updateThread(f.rt, helper, { thread_id: human, title: 'X' }), /human named/);
  assert.throws(() => updateThread(f.rt, helper, { thread_id: agent, title: 'X' }), (err) => err.code === 'access');
  assert.throws(() => updateThread(f.rt, helper, { thread_id: scheduled, title: 'X' }), (err) => err.code === 'access');
  assert.throws(() => updateThread(f.rt, helper, { thread_id: hive, bead_id: '' }), (err) => err.code === 'access' && /move a topic/.test(err.message));
  assert.throws(() => updateThread(f.rt, helper, { thread_id: hive, title: 'X', bead_id: 'hive-abc' }), (err) => err.code === 'access');
  assert.equal(JSON.stringify(f.metadata.read().threads), before);
});

test('the backlog excerpt is the queen answer, not an earlier session message', async (t) => {
  const f = await fixture(t);
  const id = await topic(f, 'cell_a', 'What happened to the release?');
  f.metadata.mutate((d) => {
    const list = d.conversation.cell_a;
    const human = list.find((m) => m.threadId === id);
    list.push({ id: 'msg_update', threadId: id, author: 'session', sessionId: AGENT, role: 'worker', text: 'Worker progress note', at: human.at + 1 });
    list.push({ id: 'msg_reply', threadId: id, author: 'session', sessionId: QUEEN, role: 'queen', text: 'It shipped on Tuesday', at: human.at + 2, answers: [human.id] });
    human.response.answers.push({ messageId: 'msg_reply', sessionId: QUEEN, at: human.at + 2 });
  });
  const backlog = retitleBacklog(f.rt, actor(f, 'cell_a', HELPER, 'worker'));
  assert.deepEqual(backlog.topics.map((x) => [x.thread_id, x.first_answer]), [[id, 'It shipped on Tuesday']]);
});

test('a topic whose only human message was withdrawn unanswered is not in the backlog', async (t) => {
  const f = await fixture(t);
  const withdrawn = await topic(f, 'cell_a', 'Never mind');
  f.metadata.mutate((d) => { for (const m of d.conversation.cell_a) if (m.threadId === withdrawn) m.response.withdrawn = { by: 'human', at: 1 }; });
  const helper = actor(f, 'cell_a', HELPER, 'worker');
  assert.deepEqual(topicsToRetitle(f.metadata.read(), 'cell_a'), []);
  assert.deepEqual(retitleBacklog(f.rt, helper), { total: 0, topics: [] });
});

test('a helper cannot rename a topic in another hive', async (t) => {
  const f = await fixture(t);
  const other = await topic(f, 'cell_b', 'Other hive');
  assert.throws(() => updateThread(f.rt, actor(f, 'cell_a', HELPER, 'worker'), { thread_id: other, title: 'X' }));
  assert.equal(titleOf(f, 'cell_b', other).titleBy, 'hive');
});
