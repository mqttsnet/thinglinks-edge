import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ringModel, radarModel } from './chart-model.ts';

test('ring distinguishes empty known counts from unknown input without making a full success ring', () => {
  assert.equal(ringModel(null).state, 'unknown');
  const empty = ringModel([{ label: '正常', value: 0, color: 'green' }]);
  assert.equal(empty.state, 'empty'); assert.equal(empty.arcs.length, 0);
  assert.equal(ringModel([{ label: '正常', value: Number.NaN, color: 'green' }]).state, 'unknown');
  assert.equal(ringModel([{ label: '正常', value: -1, color: 'green' }]).state, 'unknown');
});

test('ring proportions count unknown as its own category and total exactly one circle', () => {
  const model = ringModel([
    { label: '在线', value: 3, color: 'green' },
    { label: '离线', value: 1, color: 'red' },
    { label: '待确认', value: 2, color: 'grey' },
  ]);
  assert.equal(model.total, 6);
  assert.deepEqual(model.arcs.map((item) => item.fraction), [0.5, 1 / 6, 1 / 3]);
  assert.ok(Math.abs(model.arcs.reduce((sum, item) => sum + item.fraction, 0) - 1) < 1e-9);
});

test('radar leaves missing or unreliable metrics absent and never closes a partial polygon', () => {
  const model = radarModel([20, null, 40, 60]);
  assert.equal(model.polygon, null); assert.equal(model.points[1], null);
  assert.equal(model.points.filter(Boolean).length, 3);
  assert.equal(radarModel([Number.NaN, -1, null, Infinity]).points.filter(Boolean).length, 0);
});

test('radar preserves real load above 100 and clips only drawing while zero stays measured', () => {
  const model = radarModel([240, 0, 50, 25]);
  assert.equal(model.points[0]?.value, 240); assert.equal(model.points[0]?.clipped, true);
  assert.equal(model.points[0]?.y, 36);
  assert.equal(model.points[1]?.value, 0); assert.equal(model.points[1]?.x, 160);
  assert.notEqual(model.polygon, null);
  assert.notEqual(radarModel([0, 0, 0, 0]).polygon, null);
});
