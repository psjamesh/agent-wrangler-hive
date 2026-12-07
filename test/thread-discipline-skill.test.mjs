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
  assert.match(skill, /put it \(and `reply_to`.*in the brief/);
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

test('skills name explicit destinations, new_topic and the child-cell rule', () => {
  for (const name of ['hive-queen', 'hive-worker']) {
    const skill = read(name);
    assert.match(skill, /Every publish and request names its destination/);
    assert.match(skill, /`new_topic: \{title, reason\}`/);
    assert.match(skill, /`thread_title` is deprecated; a request still requires its own `title`/);
    assert.match(skill, /refuses a post or request without a destination and lists candidate topics; retry with the right destination/);
    assert.match(skill, /`new_topic\.distinct_from`/);
    assert.doesNotMatch(skill, /warning mode/);
    assert.doesNotMatch(skill, /never chooses/);
    assert.doesNotMatch(skill, /Topic and cell context disagree/);
    assert.doesNotMatch(skill, /takes no `thread_title`/);
    assert.doesNotMatch(skill, /short opener/);
  }
  const queen = read('hive-queen');
  assert.match(queen, /pass its `thread_id` to `hive_spawn_worker` \(or set `origin_thread_id` with `hive_update_bead`\)/);
  assert.match(queen, /pass the right `thread_id` \(or `reply_to`\) to `hive_forward_request`, naming a topic or message the human can see/);
  assert.match(queen, /only while the request is still queen-stage, before its first forward/);
  assert.doesNotMatch(queen, /Before the human has ever seen/);
  assert.match(queen, /destination is fixed and `hive_answer_request` no longer applies/);
  assert.doesNotMatch(queen, /destination is fixed; answer with `hive_answer_request`/);
  assert.match(queen, /Hive refuses `answers` ids from other topics/);
  assert.match(queen, /its own `bead_id`; the topic keeps the parent's anchor/);
  assert.match(read('hive-worker'), /`origin_topic`/);
});
