const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const UNDERLINE = /^ {0,3}(-{3,}|=+)[ \t]*$/;

export function withoutSetextHeadings(text) {
  const lines = String(text ?? '').split('\n');
  const out = [];
  let fence = null;
  for (const line of lines) {
    const open = FENCE.exec(line.replace(/\r$/, ''));
    if (fence) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length && !open[2].trim()) fence = null;
      out.push(line);
      continue;
    }
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = open[1];
      out.push(line);
      continue;
    }
    const underline = UNDERLINE.exec(line.replace(/\r$/, ''));
    const previous = out.length ? out[out.length - 1] : '';
    if (!underline || !previous.trim()) {
      out.push(line);
      continue;
    }
    out.push('', '---');
  }
  return out.join('\n');
}
