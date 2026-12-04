import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = name => readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8');

test('queen skill keeps one subject per topic and links successors instead of repurposing drifted topics', () => {
  const skill = read('hive-queen');
  assert.match(skill, /## One subject per topic/);
  assert.match(skill, /One subject per message/);
  assert.match(skill, /Stop drift, link a successor/);
  assert.match(skill, /Before forwarding a worker request, check its topic/);
  assert.match(skill, /put its `thread_id`.*in the brief/);
  for (const q of [/What single subject is this\?/, /Which message or topic already carries it\?/, /why is a new topic needed\?/, /for the human, or for a cell\?/]) assert.match(skill, q);
  for (const ex of [/Child cell continuing/, /Merge approval/, /Incidental status/]) assert.match(skill, ex);
  assert.doesNotMatch(skill, /rename it or move it to the item/);
});

test('worker skill carries the originating topic into requests', () => {
  const skill = read('hive-worker');
  assert.match(skill, /Carry your originating topic/);
  assert.match(skill, /pass it on every request and publish about that subject/);
  assert.match(skill, /One subject per message/);
  assert.match(skill, /what single subject is this/);
});

test('skills explain that requests cannot title a new topic', () => {
  for (const name of ['hive-queen', 'hive-worker']) {
    const skill = read(name);
    assert.match(skill, /`hive_request_input` takes no `thread_title` \(it still requires `title`\), and with `bead_id` alone it joins that cell's only topic/);
    assert.match(skill, /publish a short opener.*then raise the request with that topic's `thread_id`/);
  }
});
