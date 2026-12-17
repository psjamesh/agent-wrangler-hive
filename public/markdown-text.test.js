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

test('without a markdown parser the text is left as it is', () => {
  assert.equal(withoutSetextHeadings(draft, null), draft);
});

test('markdown() hands the host renderer the normalised text', (t) => {
  const before = { document: globalThis.document, markdownit: globalThis.markdownit };
  globalThis.document = { createElement: () => ({ setAttribute() {}, append() {}, querySelectorAll: () => [], childNodes: [] }), createTextNode: String };
  globalThis.markdownit = () => ({ parse: () => [{ type: 'heading_open', markup: '-', map: [0, 2] }] });
  t.after(() => Object.assign(globalThis, before));
  let seen;
  markdown({ ui: { markdownPreview: (md) => { seen = md; return ''; } } }, 'Para\n---');
  assert.equal(seen, 'Para\n***');
});

const core = process.env.HIVE_TEST_CORE;

async function board() {
  const mod = { exports: {} };
  vm.runInNewContext(readFileSync(path.resolve(core, 'public/vendor/markdown-it.min.js'), 'utf8'), { module: mod, exports: mod.exports });
  const { createRenderer } = await import(pathToFileURL(path.resolve(core, 'public/markdown-preview.js')).href);
  const markdownit = mod.exports;
  const md = markdownit({ html: false, linkify: true, typographer: false, breaks: false });
  const render = createRenderer(markdownit);
  return { render, fixed: (text) => render(withoutSetextHeadings(text, md)), md };
}

test('a draft fenced by --- lines renders as paragraphs between rules, with no heading', { skip: !core }, async () => {
  const { render, fixed } = await board();
  assert.match(render(draft), /<h2>/, 'the unpatched renderer turns the draft into a heading');
  const html = fixed(draft);
  assert.doesNotMatch(html, /<h\d/);
  assert.equal(html, render([
    'Here is a Slack draft for the channel:',
    '',
    '---',
    '',
    'Hi team, the release is going out today.',
    'Shout if anything looks off.',
    '',
    '---',
    '',
    'Let me know if you want changes.',
  ].join('\n')));
});

test('=== underlines and CRLF text also become rules', { skip: !core }, async () => {
  const { render, fixed } = await board();
  assert.equal(fixed('Title\n==='), render('Title\n\n---'));
  assert.equal(fixed('Title\r\n  ====  \r\nnext'), render('Title\n\n---\n\nnext'));
});

test('rules stay inside the list item or quote they were written in', { skip: !core }, async () => {
  const { render, fixed } = await board();
  assert.match(render('- first\n  ---\n- second'), /<h2>/);
  assert.equal(fixed('- first\n  ---\n- second'), '<ul>\n<li>first\n<hr>\n</li>\n<li>second</li>\n</ul>\n');
  assert.equal(fixed('> Paragraph\n> ---'), render('> Paragraph\n>\n> ---'));
  assert.equal(fixed('> > deep\n> > ==='), render('> > deep\n> >\n> > ---'));
});

test('ATX headings, tables, code and rules after blank lines render unchanged', { skip: !core }, async () => {
  const { render, fixed } = await board();
  for (const text of [
    '# Heading\n\nBody',
    '## Heading\n---',
    'Para\n\n---\n\nMore',
    '| a |\n---\n| b |',
    '| a | b |\n|---|---|\n| 1 | 2 |',
    'a | b\n--- | ---',
    '```\nTitle\n---\n```',
    '~~~~md\nTitle\n===\n~~~\nstill code\n---\n~~~~',
    '    Title\n    ---',
    '- ```\n  Title\n  ---\n  ```',
  ]) assert.equal(fixed(text), render(text), text);
  assert.match(fixed('# Heading\n\nBody'), /<h1>Heading<\/h1>/);
});

test('fences inside lists and fence-like indented code do not hide later underlines', { skip: !core }, async () => {
  const { render, fixed } = await board();
  for (const text of ['- ```\n  code\n  ```\n\nParagraph\n---', '    ```\n\nParagraph\n---']) {
    const html = fixed(text);
    assert.doesNotMatch(html, /<h2>/, text);
    assert.equal(html, render(text.replace(/\n---$/, '\n\n---')), text);
  }
});
