import test from 'node:test';
import assert from 'node:assert/strict';
import { COMPOSER_HEIGHT_KEY, composerBounds, storedComposerHeight } from './composer-resize.js';

test('composer height bounds run from a floor to 60% of the viewport', () => {
  assert.deepEqual(composerBounds(800), { min: 72, max: 480 });
  assert.deepEqual(composerBounds(100), { min: 72, max: 72 });
});

test('the stored composer height is one global key and ignores bad values', () => {
  const store = new Map();
  const storage = { getItem: k => store.get(k) ?? null };
  assert.equal(storedComposerHeight(storage), null);
  store.set(COMPOSER_HEIGHT_KEY, '240');
  assert.equal(COMPOSER_HEIGHT_KEY, 'hive:composer-height');
  assert.equal(storedComposerHeight(storage), 240);
  store.set(COMPOSER_HEIGHT_KEY, 'tall');
  assert.equal(storedComposerHeight(storage), null);
  assert.equal(storedComposerHeight({ getItem() { throw new Error('blocked'); } }), null);
});
