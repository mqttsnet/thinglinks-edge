import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildModbusPointPlan } from './modbus-point-plan.ts';

const point = (source: number, overrides: Record<string, unknown> = {}) => ({
  source: String(source), property: `p${source}`, dataType: 'uint16be', functionCode: '3', scale: 1, offset: 0, ...overrides,
});
const defaults = { unitId: 1, interval: 5, serviceCode: 'telemetry' };

test('sparse point ranges merge adjacent and overlapping reads without crossing address holes', () => {
  const plan = buildModbusPointPlan([point(10), point(11), point(100), point(10, { property: 'copy', serviceCode: 'other' })], defaults);
  assert.equal(plan.groups.length, 1);
  assert.deepEqual(plan.groups[0]?.blocks.map(block => [block.address, block.quantity, block.pointIndexes]), [
    [10, 2, [0, 3, 1]], [100, 1, [2]],
  ]);
  assert.equal(plan.points[3]?.serviceCode, 'other');
});

test('station, function code and effective interval form separate scheduling groups', () => {
  const plan = buildModbusPointPlan([
    point(0), point(1, { functionCode: '4' }), point(2, { unitId: 255 }),
    point(3, { pollInterval: 0.1 }), point(4, { unitId: 0 }),
    point(5, { functionCode: '1', dataType: 'boolean' }), point(6, { functionCode: '2', dataType: 'boolean' }),
  ], defaults);
  assert.deepEqual(plan.groups.map(group => [group.unitId, group.fc, group.intervalMs]), [
    [1, 3, 5000], [1, 4, 5000], [255, 3, 5000], [1, 3, 100], [0, 3, 5000], [1, 1, 5000], [1, 2, 5000],
  ]);
});

test('request splitting preserves two-register points and handles maximum addresses', () => {
  const points = Array.from({ length: 63 }, (_, i) => point(i * 2, { dataType: 'float32be' }));
  const plan = buildModbusPointPlan(points, defaults);
  assert.deepEqual(plan.groups[0]?.blocks.map(block => [block.address, block.quantity]), [[0, 124], [124, 2]]);
  assert.doesNotThrow(() => buildModbusPointPlan([point(65535)], defaults));
  assert.doesNotThrow(() => buildModbusPointPlan([point(65534, { dataType: 'float32be' })], defaults));
  assert.throws(() => buildModbusPointPlan([point(65535, { dataType: 'float32be' })], defaults), /65535.*65536/);
});

test('300 points remain bounded without joining widely separated sparse addresses', () => {
  const plan = buildModbusPointPlan(Array.from({ length: 300 }, (_, i) => point(i * 2)), defaults);
  assert.equal(plan.points.length, 300); assert.equal(plan.groups[0]?.blocks.length, 300);
  assert.throws(() => buildModbusPointPlan(Array.from({ length: 301 }, (_, i) => point(i)), defaults), /300/);
});

test('boolean reads reject register decoding and accidental numeric scaling', () => {
  for (const dataType of ['uint16be', 'float32be']) {
    assert.throws(() => buildModbusPointPlan([point(0, { functionCode: '1', dataType })], defaults), /布尔/);
  }
  assert.throws(() => buildModbusPointPlan([point(0, { dataType: 'boolean' })], defaults), /寄存器/);
  assert.throws(() => buildModbusPointPlan([point(0, { functionCode: '2', dataType: 'boolean', scale: 2 })], defaults), /倍率/);
});

test('invalid addresses, station IDs, periods and function codes identify their point row', () => {
  for (const overrides of [
    { source: '-1' }, { source: '1.5' }, { source: '1e2' }, { source: '65536' },
    { unitId: -1 }, { unitId: 256 }, { unitId: null }, { pollInterval: 0 }, { pollInterval: null },
    { pollInterval: 86401 }, { functionCode: '5' }, { functionCode: 3 }, { scale: Infinity },
  ]) assert.throws(() => buildModbusPointPlan([point(0, overrides)], defaults), /第 1 行/);
  assert.throws(() => buildModbusPointPlan([point(0), point(1, { property: 'p0' })], defaults), /重复/);
});
