import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = name => readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8');
const section = (text, heading) => text.split(`## ${heading}\n`)[1].split('\n## ')[0];

test('worker skill carries the three typed result mail templates', () => {
  const mail = section(read('hive-worker'), 'Result mail');
  for (const header of [/^READY — <cell>/m, /^BLOCKED — <cell>/m, /^INVESTIGATION DONE — <cell>/m]) assert.match(mail, header);
  for (const field of [/head <full SHA>/, /Review: <round, verdict, approved full SHA>/, /Checks at <UTC time>: required/, /excluded/, /Gaps:/, /Delivery: <claim owner/]) assert.match(mail, field);
  assert.match(mail, /Never send the same long body by mail and in a Hive post/);
  assert.match(mail, /an unknown required gate means not ready/);
  assert.match(mail, /never grants merge approval/);
});

test('queen skill bounds retrieval with verification exceptions and consumes result mail', () => {
  const queen = read('hive-queen');
  assert.match(queen, /Bound your own retrieval/);
  assert.match(queen, /about 8k characters per result/);
  assert.match(queen, /a capped read never proves completeness or absence/);
  assert.match(queen, /Never shorten governing instructions, merge gates, required or failed checks, review verdicts/);
  assert.match(queen, /hive-worker\/SKILL\.md#result-mail/);
  assert.match(queen, /“all green” is not a gate/);
});
