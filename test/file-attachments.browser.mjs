import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';

const page = `<!doctype html><html><body><div id="root"></div><script type="module">
import { imageComposer, imageDraft, messageImages } from '/public/attachments.js';
window.stage = async () => {
  const ui = {}, key = 'files', textarea = document.createElement('textarea'), root = document.getElementById('root');
  root.replaceChildren(textarea, imageComposer({ ui, key, textarea, root, onChange() {} }));
  const dt = new DataTransfer();
  dt.items.add(new File(['# Notes'], 'notes.md'));
  dt.items.add(new File(['{"a":1}\\n'], 'events.jsonl'));
  dt.items.add(new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' }));
  dt.items.add(new File(['<svg onload="window.pwned=1"/>'], 'logo.svg', { type: 'image/svg+xml' }));
  const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
  textarea.dispatchEvent(event);
  await new Promise(r => setTimeout(r, 100));
  return { prevented: event.defaultPrevented, frames: imageDraft(ui, key).frames().map(f => [f.name, f.mime]), chips: root.querySelectorAll('.hive-file-chip').length, error: root.querySelector('.hive-image-error').textContent };
};
window.preview = async () => {
  const body = '<script>window.pwned=1<\\/script><img src=x onerror="window.pwned=1">';
  const blobs = [];
  const create = URL.createObjectURL;
  URL.createObjectURL = (blob) => { blobs.push(blob.type); return create.call(URL, blob); };
  HTMLAnchorElement.prototype.click = function () { blobs.push(this.getAttribute('download')); };
  const ctx = { send(msg, options) { setTimeout(() => options.onReply({ ok: true, mime: 'text/html', dataBase64: btoa(msg.file.endsWith('.pdf') ? '%PDF-1.4' : body) })); } };
  const row = messageImages({ id: 'msg_x', attachments: [{ file: 'notes.md', alt: 'notes.md', mime: 'text/markdown', size: 70 }, { file: 'report.pdf', alt: 'report.pdf', mime: 'application/pdf', size: 8 }] }, { id: 'cell' }, {}, ctx);
  document.getElementById('root').replaceChildren(row);
  row.querySelector('[aria-label="Open notes.md"]').click();
  await new Promise(r => setTimeout(r, 100));
  const pre = document.querySelector('dialog pre');
  const shown = pre.textContent, elements = pre.children.length;
  document.querySelector('dialog').close();
  row.querySelector('[aria-label="Download notes.md"]').click();
  row.querySelector('[aria-label="Download report.pdf"]').click();
  await new Promise(r => setTimeout(r, 100));
  return { shown, elements, pwned: window.pwned === 1, blobs };
};
window.ready = true;
</script></body></html>`;

test('text, JSON, JSONL and PDF files stage as chips, preview as plain text and download without HTML types (isolated Chrome, synthetic data)', { skip: !process.env.HIVE_TEST_CHROME ? 'Set HIVE_TEST_CHROME to a Chrome binary' : !process.env.HIVE_TEST_CDP ? 'Set HIVE_TEST_CDP to an isolated Chrome port' : false }, async (t) => {
  const port = Number(process.env.HIVE_TEST_CDP);
  assert.ok(Number.isInteger(port) && port > 0 && port !== 7777, 'Set HIVE_TEST_CDP to an explicitly allocated isolated headless Chrome port');
  const server = http.createServer(async (req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(page); return; }
    if (!/^\/public\/[\w.-]+$/.test(req.url)) { res.writeHead(404).end(); return; }
    try {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(await readFile(new URL(`..${req.url}`, import.meta.url)));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${port}`;
  const target = await (await fetch(`${origin}/json/new?http://127.0.0.1:${server.address().port}/`, { method: 'PUT' })).json();
  t.after(() => fetch(`${origin}/json/close/${target.id}`));
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  t.after(() => socket.close());
  await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (!message.id) return;
    const promise = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) promise.reject(message.error); else promise.resolve(message.result);
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const run = async (expression) => {
    const r = await call('Runtime.evaluate', { expression: `(async()=>{const deadline=Date.now()+20000;while(!window.ready&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));${expression}})()`, awaitPromise: true, returnByValue: true });
    assert.equal(r.exceptionDetails, undefined, JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };

  const staged = await run('return stage();');
  assert.equal(staged.prevented, true, JSON.stringify(staged));
  assert.deepEqual(staged.frames, [['notes.md', 'text/markdown'], ['events.jsonl', 'application/x-ndjson'], ['report.pdf', 'application/pdf']], JSON.stringify(staged));
  assert.equal(staged.chips, 3, JSON.stringify(staged));
  assert.match(staged.error, /logo\.svg/);

  const shown = await run('return preview();');
  assert.equal(shown.shown, '<script>window.pwned=1</script><img src=x onerror="window.pwned=1">', JSON.stringify(shown));
  assert.equal(shown.elements, 0, JSON.stringify(shown));
  assert.equal(shown.pwned, false, JSON.stringify(shown));
  assert.deepEqual(shown.blobs, ['text/plain;charset=utf-8', 'notes.md', 'application/octet-stream', 'report.pdf'], JSON.stringify(shown));
});
