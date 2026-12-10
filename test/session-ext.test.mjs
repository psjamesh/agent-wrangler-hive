import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanSessionExt, launchExt } from '../server/session-ext.js';

test('extension launch settings keep other extensions\' slices and drop Hive\'s own', () => {
  assert.equal(cleanSessionExt(undefined), undefined);
  assert.deepEqual(cleanSessionExt({}), {});
  assert.deepEqual(cleanSessionExt({ logins: { login: 'personal' }, other: null, hive: { launchId: 'forged' } }), { logins: { login: 'personal' }, other: null });
});

test('malformed extension launch settings are refused', () => {
  for (const bad of [null, 'x', [], [{ login: 'a' }], { logins: 'personal' }, { logins: ['a'] }, { Logins: {} }, { '__proto__': {} }, { 'a b': {} }, { x: { big: 'y'.repeat(17000) } }]) {
    assert.throws(() => cleanSessionExt(bad), /extension|too large/i, JSON.stringify(bad)?.slice(0, 60));
  }
  assert.throws(() => cleanSessionExt(JSON.parse('{"__proto__": {"polluted": true}}')), /extension/i);
  assert.equal({}.polluted, undefined);
});

test('spawn ext puts Hive\'s own slice last so a stored hive key can never override it', () => {
  const cell = { sessionExt: { logins: { login: 'personal' }, hive: { launchId: 'forged' } } };
  const ext = launchExt(cell, { workerLaunchId: 'w1' });
  assert.deepEqual(ext, { logins: { login: 'personal' }, hive: { workerLaunchId: 'w1' } });
  ext.logins.login = 'changed';
  assert.equal(cell.sessionExt.logins.login, 'personal');
  assert.deepEqual(launchExt({}, { launchId: 'q' }), { hive: { launchId: 'q' } });
  assert.deepEqual(launchExt({ sessionExt: 'bad' }, { launchId: 'q' }), { hive: { launchId: 'q' } });
});
