import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { FLOAT32_DECIMAL, float32Decimal } from './float32.ts';

test('Manager and Function-node float32 rules agree and never change the float32 value', () => {
  const snippet = vm.runInNewContext(`${FLOAT32_DECIMAL}float32Decimal`) as (value: number) => number;
  for (const value of [21.3, -0.1, 0.3, 123456.7, 16777215, 3.4028234663852886e38, 1.401298464324817e-45, 0, 1e-7, 2.5]) {
    const stored = Math.fround(value), tidy = float32Decimal(stored);
    assert.equal(snippet(stored), tidy, String(value));
    assert.equal(Math.fround(tidy), stored, `${value} stays the same float32`);
  }
  assert.equal(float32Decimal(Math.fround(21.3)), 21.3);
});
