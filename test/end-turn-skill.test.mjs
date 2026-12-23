import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = name => readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8');
const section = (text, heading) => text.split(`## ${heading}\n`)[1].split('\n## ')[0];

test('worker skill tells sessions to end the turn instead of polling', () => {
  const rule = section(read('hive-worker'), 'End the turn instead of polling');
  assert.match(rule, /fails or times out, do not retry it in a loop/);
  assert.match(rule, /Stop any background job it left, including one your harness moved to the background for you/);
  assert.match(rule, /Record the state on the cell \(`summary`, `next_action`, `waiting_for`\) and end the turn\./);
  assert.match(rule, /register a wait with `hive_report_pr_wait` \(below\), then end the turn\./);
  assert.match(rule, /If no wait fits, record the handoff on the cell and end the turn\./);
  assert.doesNotMatch(rule, /rely on core's PR notices/);
  assert.match(rule, /Never sleep/);
  assert.match(rule, /Do not end a turn with a background command still running unless something will report its result/);
});

test('queen skill applies the end-the-turn rule to its own turns', () => {
  const queen = read('hive-queen');
  assert.match(queen, /hive-worker\/SKILL\.md#end-the-turn-instead-of-polling/);
  assert.match(queen, /Your own turns follow/);
});
