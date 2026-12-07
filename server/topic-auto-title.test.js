import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MetadataStore } from './metadata-store.js';
import { autoTitle, recordHumanInput, retitleLinkTopics } from './conversation.js';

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
