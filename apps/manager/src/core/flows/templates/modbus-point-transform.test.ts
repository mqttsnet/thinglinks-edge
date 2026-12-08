import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Script, createContext } from 'node:vm';
import { buildModbusPointPlan } from './modbus-point-plan.ts';
import { decodeModbusPointGroup, modbusPointTransformScript } from './modbus-point-transform.ts';

const point = (source: string, property: string, overrides: Record<string, unknown> = {}) => ({ source, property, dataType: 'uint16be', scale: 1, offset: 0, ...overrides });
const defaults = { unitId: 1, interval: 5, serviceCode: 'telemetry' };

test('sparse group decoding maps only corresponding addresses and retains raw and scaled values', () => {
  const plan = buildModbusPointPlan([point('10', 'temp', { scale: 0.1, offset: 1 }), point('100', 'pressure'),
    point('10', 'temp', { serviceCode: 'other', scale: 2 })], defaults);
  const result = decodeModbusPointGroup(plan, 0, [[250], [8]]);
  assert.deepEqual(result.services, [
    { serviceCode: 'telemetry', values: { temp: 26, pressure: 8 } }, { serviceCode: 'other', values: { temp: 500 } },
  ]);
  assert.deepEqual(result.readings.map(reading => [reading.pointIndex, reading.rawValue, reading.value]), [[0, 250, 26], [2, 250, 500], [1, 8, 8]]);
});

test('all existing register endianness and signed decoding remain available', () => {
  for (const [dataType, words, expected] of [
    ['uint16be', [0x1234], 0x1234], ['uint16le', [0x1234], 0x3412], ['int16be', [0xffff], -1], ['int16le', [0xffff], -1],
    ['uint32be', [1, 2], 65538], ['uint32le', [1, 2], 33554688], ['int32be', [0xffff, 0xffff], -1], ['int32le', [0xffff, 0xffff], -1],
    ['float32be', [0x3fc0, 0], 1.5], ['float32le', [0, 0xc03f], 1.5], ['float32swap', [0, 0x3fc0], 1.5],
  ] as const) {
    const plan = buildModbusPointPlan([point('10', 'value', { dataType })], defaults);
    assert.equal(decodeModbusPointGroup(plan, 0, [[...words]]).services[0]?.values.value, expected, dataType);
  }
});

test('bit reads accept native boolean or binary values and ignore only byte padding', () => {
  const plan = buildModbusPointPlan([point('0', 'enabled', { functionCode: '1', dataType: 'boolean' }), point('1', 'running', { functionCode: '1', dataType: 'boolean' })], defaults);
  assert.deepEqual(decodeModbusPointGroup(plan, 0, [[1, false, false, false, false, false, false, false]]).services[0]?.values, { enabled: true, running: false });
  assert.throws(() => decodeModbusPointGroup(plan, 0, [[true]]), /响应/);
  assert.throws(() => decodeModbusPointGroup(plan, 0, [[1, 2]]), /响应/);
});

test('incomplete or invalid group results never produce partial telemetry', () => {
  const plan = buildModbusPointPlan([point('0', 'a'), point('100', 'b')], defaults);
  for (const blocks of [[[10]], [[10], []], [[10], [65536]], [[10], [NaN]]]) assert.throws(() => decodeModbusPointGroup(plan, 0, blocks), /响应/);
  assert.throws(() => decodeModbusPointGroup(plan, 5, []), /分组/);
  const floating = buildModbusPointPlan([point('0', 'a', { dataType: 'float32be' })], defaults);
  assert.throws(() => decodeModbusPointGroup(floating, 0, [[0x7fc0, 0]]), /有限/);
});

test('generated Function maps one complete group, removes forged services and rejects unknown group indices', () => {
  const plan = buildModbusPointPlan([point('0', 'a'), point('1', 'b', { serviceCode: 'other' }), point('100', 'slow', { pollInterval: 30 })], defaults);
  const errors: string[] = [], sandbox = createContext({ Buffer, node: { error: (message: string) => errors.push(message) } });
  const run = (payload: unknown) => { sandbox.msg = { payload, _tleServices: [{ serviceCode: 'forged', values: { x: 1 } }] }; return new Script(`(function(msg){${modbusPointTransformScript(plan, 'device-1')}})(msg)`).runInContext(sandbox); };
  const result = run({ groupIndex: 0, blocks: [[20, 30]] });
  assert.deepEqual(JSON.parse(JSON.stringify(result._tleServices)), [{ serviceCode: 'telemetry', values: { a: 20 } }, { serviceCode: 'other', values: { b: 30 } }]);
  assert.equal(result.nodeId, 'device-1'); assert.equal(result.serviceId, 'telemetry');
  assert.equal(run({ groupIndex: 1, blocks: [[40]] })._tleServices, undefined);
  assert.equal(run({ groupIndex: 3, blocks: [] }), null); assert.equal(errors.length, 1);
});

test('scaled values drop binary floating-point tails and float registers report the shortest decimal of the same float32', () => {
  const plan = buildModbusPointPlan([point('0', 'a', { scale: 0.1 }), point('1', 'b', { scale: 0.1, offset: 0.2 }), point('2', 'c', { dataType: 'float32be' })], defaults);
  const result = decodeModbusPointGroup(plan, 0, [[237, 1, 0x41bb, 0x999a]]);
  assert.deepEqual(result.services[0]!.values, { a: 23.7, b: 0.3, c: 23.45 });
});
