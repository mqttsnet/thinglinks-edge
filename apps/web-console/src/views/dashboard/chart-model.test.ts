import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shareModel, meterModel } from './chart-model.ts';

test('share bar distinguishes empty known counts from unknown input without drawing a full success bar', () => {
  assert.equal(shareModel(null).state, 'unknown');
  const empty = shareModel([{ label: '正常', value: 0, color: 'green' }]);
  assert.equal(empty.state, 'empty'); assert.equal(empty.slices.length, 0);
  assert.equal(shareModel([{ label: '正常', value: Number.NaN, color: 'green' }]).state, 'unknown');
  assert.equal(shareModel([{ label: '正常', value: -1, color: 'green' }]).state, 'unknown');
});

test('share bar proportions count unknown as its own category and add up to the whole bar', () => {
  const model = shareModel([
    { label: '在线', value: 3, color: 'green' },
    { label: '离线', value: 1, color: 'red' },
    { label: '待确认', value: 2, color: 'grey' },
  ]);
  assert.equal(model.total, 6);
  assert.deepEqual(model.slices.map((item) => item.fraction), [0.5, 1 / 6, 1 / 3]);
  assert.ok(Math.abs(model.slices.reduce((sum, item) => sum + item.fraction, 0) - 1) < 1e-9);
});

test('meter leaves missing or unreliable metrics absent instead of drawing them as zero', () => {
  assert.equal(meterModel(null), null);
  assert.equal(meterModel(undefined), null);
  assert.equal(meterModel(Number.NaN), null);
  assert.equal(meterModel(-1), null);
  assert.equal(meterModel(Infinity), null);
  assert.deepEqual(meterModel(0), { value: 0, fill: 0, level: 'normal', clipped: false });
});

test('meter keeps the real reading above 100 and caps only the drawn bar', () => {
  assert.deepEqual(meterModel(240), { value: 240, fill: 100, level: 'high', clipped: true });
  assert.equal(meterModel(79.9)?.level, 'normal');
  assert.equal(meterModel(80)?.level, 'warn');
  assert.equal(meterModel(95)?.level, 'high');
  assert.equal(meterModel(42)?.fill, 42);
});
