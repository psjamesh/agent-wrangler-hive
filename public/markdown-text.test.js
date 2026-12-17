import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { withoutSetextHeadings } from './markdown-text.js';
import { markdown } from './dom.js';

const draft = [
  'Here is a Slack draft for the channel:',
  '---',
  'Hi team, the release is going out today.',
  'Shout if anything looks off.',
  '---',
  'Let me know if you want changes.',
].join('\n');

test('a --- line under a paragraph becomes a rule after that paragraph', () => {
  assert.equal(withoutSetextHeadings(draft), [
    'Here is a Slack draft for the channel:',
    '',
    '---',
    'Hi team, the release is going out today.',
    'Shout if anything looks off.',
    '',
    '---',
    'Let me know if you want changes.',
  ].join('\n'));
});

test('an === line under a paragraph also becomes a rule', () => {
  assert.equal(withoutSetextHeadings('Title\n==='), 'Title\n\n---');
  assert.equal(withoutSetextHeadings('Title\r\n  ====  \r\nnext'), 'Title\r\n\n---\nnext');
});

test('leaves ATX headings, rules after blank lines, short dashes, tables and code alone', () => {
  for (const text of [
    '# Heading\n\nBody',
    'Para\n\n---\n\nMore',
    'Para\n-',
    'Para\n--',
    '| a | b |\n|---|---|\n| 1 | 2 |',
    'a | b\n--- | ---',
    '```\nTitle\n---\n```',
    '~~~~md\nTitle\n===\n~~~\nstill code\n---\n~~~~',
    'Para\n    ---',
  ]) assert.equal(withoutSetextHeadings(text), text, text);
});

test('resumes after a fenced block closes', () => {
  assert.equal(withoutSetextHeadings('```\ncode\n```\nPara\n---'), '```\ncode\n```\nPara\n\n---');
});

test('markdown() hands the host renderer text without setext underlines', (t) => {
  const before = globalThis.document;
  globalThis.document = { createElement: () => ({ setAttribute() {}, append() {}, querySelectorAll: () => [], childNodes: [] }), createTextNode: String };
  t.after(() => { globalThis.document = before; });
  let seen;
  markdown({ ui: { markdownPreview: (md) => { seen = md; return ''; } } }, draft);
  assert.equal(seen, withoutSetextHeadings(draft));
});

const core = process.env.HIVE_TEST_CORE;

test('the board renderer shows the draft as paragraphs between rules, with no heading', { skip: !core }, async () => {
  const mod = { exports: {} };
  vm.runInNewContext(readFileSync(path.resolve(core, 'public/vendor/markdown-it.min.js'), 'utf8'), { module: mod, exports: mod.exports });
  const { createRenderer } = await import(pathToFileURL(path.resolve(core, 'public/markdown-preview.js')).href);
  const render = createRenderer(mod.exports);
  const raw = render(draft);
  assert.match(raw, /<h2>/, 'the unpatched renderer still turns the draft into a heading');
  const html = render(withoutSetextHeadings(draft));
  assert.doesNotMatch(html, /<h\d/);
  assert.equal(html.match(/<hr>/g)?.length, 2);
  assert.match(html, /<p>Hi team, the release is going out today\.\nShout if anything looks off\.<\/p>/);
  assert.match(html, /<p>Let me know if you want changes\.<\/p>/);
  assert.match(render(withoutSetextHeadings('# Heading\n\nBody')), /<h1>Heading<\/h1>/);
  assert.doesNotMatch(render(withoutSetextHeadings('Title\n===')), /<h1>/);
});
