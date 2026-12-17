import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const rule = selector => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]+)\\}`))?.[1] || '';

test('fields in column forms keep their natural height instead of a 14em flex basis', () => {
  assert.match(rule('.hive-field'), /flex:\s*1 1 14em/);
  assert.match(rule('.hive-form'), /flex-direction:\s*column/);
  assert.match(rule('.hive-form:not(.hive-form-inline) > .hive-field'), /flex:\s*0 0 auto/);
});

test('inline forms still lay fields out in a growing row', () => {
  assert.match(rule('.hive-form-inline'), /flex-direction:\s*row/);
  assert.doesNotMatch(css, /^\.hive-form-inline[^\n{]*\.hive-field[^\n{]*\{[^}]*flex:\s*0 0 auto/m);
});
