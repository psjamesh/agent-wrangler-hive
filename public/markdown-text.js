let parser = null;

function defaultParser() {
  const factory = globalThis.markdownit;
  if (typeof factory !== 'function') return null;
  return (parser ||= factory({ html: false, linkify: true, typographer: false, breaks: false }));
}

export function withoutSetextHeadings(text, md = defaultParser()) {
  const source = String(text ?? '');
  if (!md || !/^[ \t>]*(-+|=+)[ \t]*$/m.test(source)) return source;
  const underlines = md.parse(source, {})
    .filter(token => token.type === 'heading_open' && (token.markup === '-' || token.markup === '=') && token.map)
    .map(token => token.map[1] - 1);
  if (!underlines.length) return source;
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  for (const index of underlines) lines[index] = lines[index].replace(/[-=]+([ \t]*)$/, '***$1');
  return lines.join('\n');
}
