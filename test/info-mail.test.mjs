import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createManifest } from '../server/manifest.js';
import { safeDeliver, sendsInfoMail } from '../server/sessions.js';

function host({ version = '2.9.0', send = true, sendResult } = {}) {
  const h = { version, delivered: [], mailed: [] };
  h.deliver = async (id, text) => { h.delivered.push({ id, text }); return { mode: 'live' }; };
  if (send) h.mail = { send: (to, text, opts) => { h.mailed.push({ to, text, opts }); if (sendResult instanceof Error) throw sendResult; return { id: 'm1' }; } };
  return h;
}

test('info notices go out as info mail on a host from API 2.9.0 that grants mail:send', async () => {
  const h = host();
  assert.equal(sendsInfoMail(h), true);
  const out = await safeDeliver(h, 'queen', 'status', null, { type: 'info' });
  assert.deepEqual(h.mailed, [{ to: 'queen', text: 'status', opts: { type: 'info' } }]);
  assert.deepEqual(h.delivered, []);
  assert.equal(out.state, 'delivered');
  assert.equal(out.type, 'info');
});

test('info notices fall back to host.deliver on an older host or without mail:send', async () => {
  for (const h of [host({ version: '2.8.9' }), host({ send: false }), host({ version: '' })]) {
    assert.equal(sendsInfoMail(h), false);
    const out = await safeDeliver(h, 'queen', 'status', null, { type: 'info' });
    assert.deepEqual(h.mailed, []);
    assert.deepEqual(h.delivered, [{ id: 'queen', text: 'status' }]);
    assert.equal(out.state, 'delivered');
  }
});

test('action notices always use host.deliver, so they still wake the recipient', async () => {
  const h = host();
  await safeDeliver(h, 'worker', 'act', null);
  await safeDeliver(h, 'worker', 'act', null, { type: 'action' });
  assert.deepEqual(h.mailed, []);
  assert.equal(h.delivered.length, 2);
});

test('a refused info mail fails without waking the recipient through host.deliver', async () => {
  const h = host({ sendResult: new Error('Recipient queen has too much unread info mail') });
  const out = await safeDeliver(h, 'queen', 'status', null, { type: 'info' });
  assert.equal(out.state, 'failed');
  assert.match(out.error, /too much unread info mail/);
  assert.deepEqual(h.delivered, []);
});

test('the manifest and the package both request mail:send', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(createManifest({ dir: '.' }).requires.includes('mail:send'));
  assert.ok(pkg.wranglerExtension.requires.includes('mail:send'));
});
