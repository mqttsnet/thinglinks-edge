import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getBuiltinTemplate, renderBuiltinTemplate } from '../catalog.ts';

const input = { host: '192.0.2.10', nodeId: 'meter', serviceCode: 'telemetry' };
const point = (source: number, overrides: Record<string, unknown> = {}) => ({ source: String(source), property: `p${source}`, dataType: 'uint16be', ...overrides });

test('sparse point collection is an independent built-in and preserves the original continuous recipe', () => {
  const template = getBuiltinTemplate('builtin:modbus-points');
  assert.ok(template); assert.equal(template.revision, '1.1.0');
  assert.equal(template.flows.find(node => node.type === 'tab')?.disabled, true);
  assert.equal(getBuiltinTemplate('builtin:modbus-tcp')?.revision, '1.4.0');
  const rendered = renderBuiltinTemplate('builtin:modbus-points', input)!;
  assert.ok(rendered); assert.equal(rendered.parameterValues?.unitId, 1);
  assert.equal(rendered.parameterValues?.interval, 5);
  const row = (rendered.parameterValues?.points as Record<string, unknown>[])[0]!;
  assert.equal(row.functionCode, '3'); assert.equal(row.unitId, undefined); assert.equal(row.pollInterval, undefined);
});

test('mixed sparse groups share one native client and one flexible reader without write or exec nodes', () => {
  const rendered = renderBuiltinTemplate('builtin:modbus-points', { ...input, points: [point(0), point(100),
    point(200, { unitId: 2, functionCode: '2', dataType: 'boolean', pollInterval: 30, serviceCode: 'status' })] })!;
  const client = rendered.flows.filter(node => node.type === 'modbus-client'); assert.equal(client.length, 1);
  assert.equal(client[0]?.bufferCommands, false); assert.equal(client[0]?.parallelUnitIdsAllowed, false);
  const reader = rendered.flows.filter(node => node.type === 'modbus-flex-getter'); assert.equal(reader.length, 1);
  assert.equal(reader[0]?.keepMsgProperties, true);
  assert.equal(rendered.flows.some(node => ['exec', 'modbus-write', 'modbus-flex-write'].includes(node.type)), false);
  assert.equal(rendered.flows.find(node => node.type === 'tl-uplink')?.serviceId, '');
  assert.ok(rendered.flows.find(node => node.id === 'presence'));
  assert.match(String(rendered.flows.find(node => node.id === 'decode')?.func), /decodeModbusPointGroup/);
});

test('sparse point collection rejects invalid station override and function/type combinations', () => {
  for (const overrides of [{ unitId: null }, { unitId: 1.5 }, { pollInterval: null }, { functionCode: '5' }, { functionCode: '1' }, { dataType: 'boolean' }]) {
    assert.throws(() => renderBuiltinTemplate('builtin:modbus-points', { ...input, points: [point(0, overrides)] }));
  }
  assert.throws(() => renderBuiltinTemplate('builtin:modbus-points', { ...input, downlinkEnabled: true }));
  assert.throws(() => renderBuiltinTemplate('builtin:modbus-points', { ...input, points: [point(0, { evil: 'unexpected' })] }), /未知/);
});

test('300 points support sparse addresses while address holes and 32-bit widths remain explicit', () => {
  const rendered = renderBuiltinTemplate('builtin:modbus-points', { ...input, points: Array.from({ length: 300 }, (_, i) => point(i * 100)) })!;
  assert.equal((rendered.parameterValues?.points as unknown[]).length, 300);
  assert.match(rendered.notes?.join(' ') ?? '', /分组.*失败/);
  assert.match(rendered.notes?.join(' ') ?? '', /旧值/);
});

test('point collection over a transparent serial server uses RTU framing and checks every station it will poll', () => {
  assert.equal(getBuiltinTemplate('builtin:modbus-points')?.revision, '1.1.0');
  const client = (values: Record<string, unknown>) => renderBuiltinTemplate('builtin:modbus-points', { ...input, ...values })!
    .flows.find(node => node.type === 'modbus-client')!;
  assert.equal(client({}).tcpType, 'DEFAULT');
  assert.equal(client({ framing: 'rtu-over-tcp', points: [point(0), point(10, { unitId: 247 })] }).tcpType, 'TELNET');
  assert.throws(() => client({ framing: 'rtu-over-tcp', unitId: 0 }), /1–247/);
  assert.throws(() => client({ framing: 'rtu-over-tcp', points: [point(0), point(10, { unitId: 0 })] }), /1–247/);
  assert.doesNotThrow(() => client({ points: [point(0), point(10, { unitId: 0 })] }));
});
