import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';

const page = `<!doctype html><html><body><div id="root"></div><script type="module">
import { imageComposer, imageDraft } from '/public/attachments.js';
import { imageSources } from '/public/clipboard-images.js';
const png = () => new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), c => c.charCodeAt(0))], 'shot.png', { type: 'image/png' });
window.paste = async (key, fill) => {
  const ui = {}, textarea = document.createElement('textarea'), root = document.getElementById('root');
  root.replaceChildren(textarea, imageComposer({ ui, key, textarea, root, onChange() {} }));
  const dt = new DataTransfer();
  fill(dt, png);
  const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
  const offered = imageSources(event.clipboardData).length;
  textarea.dispatchEvent(event);
  await new Promise(r => setTimeout(r, 50));
  return { offered, prevented: event.defaultPrevented, attached: imageDraft(ui, key).snapshot().length };
};
window.ready = true;
</script></body></html>`;

test('pasting text with emojis keeps the text while an image-only paste attaches (isolated Chrome, synthetic data)', { skip: !process.env.HIVE_TEST_CHROME ? 'Set HIVE_TEST_CHROME to a Chrome binary' : !process.env.HIVE_TEST_CDP ? 'Set HIVE_TEST_CDP to an isolated Chrome port' : false }, async (t) => {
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

  const mixed = await run(`return paste('mixed', (dt, png) => {
    dt.setData('text/plain', 'Ship it 🚀 thanks 🙏');
    dt.setData('text/html', '<p>Ship it <img src="https://example.com/rocket.png" alt="🚀"> thanks 🙏</p>');
    dt.items.add(png());
  });`);
  assert.ok(mixed.offered > 0, JSON.stringify(mixed));
  assert.equal(mixed.prevented, false, JSON.stringify(mixed));
  assert.equal(mixed.attached, 0, JSON.stringify(mixed));

  const image = await run(`return paste('image', (dt, png) => { dt.items.add(png()); });`);
  assert.equal(image.prevented, true, JSON.stringify(image));
  assert.equal(image.attached, 1, JSON.stringify(image));
});
