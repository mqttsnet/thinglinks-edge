import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIec104Plan, commonAddress, informationObjectAddress } from './iec104-address.ts';

const point = (source: unknown, property: string, dataType = 'number', extra: Record<string, unknown> = {}) => ({ source, property, dataType, scale: 1, offset: 0, ...extra });

test('information object addresses are decimal or hexadecimal 1–16777215', () => {
  assert.equal(informationObjectAddress('1001'), 1001);
  assert.equal(informationObjectAddress(' 0x4001 '), 0x4001);
  assert.equal(informationObjectAddress('16777215'), 16777215);
  for (const value of ['', '0', '16777216', '1.3.233', '-1', '10a', 'IOA1', null]) assert.throws(() => informationObjectAddress(value), /信息对象地址/, String(value));
});

test('common addresses exclude the broadcast address', () => {
  assert.equal(commonAddress(1), 1);
  assert.equal(commonAddress('65534'), 65534);
  for (const value of [0, 65535, 1.5, 'x', -1]) assert.throws(() => commonAddress(value), /公共地址/, String(value));
});

test('plan groups reads by address and type, and keeps row numbers in errors', () => {
  const plan = buildIec104Plan([point('1001', 'voltage'), point('0x3E9', 'voltageKv', 'number', { scale: 0.001 }), point('1', 'breaker', 'boolean'), point('2', 'state')], 't');
  assert.deepEqual(plan.objects, { 1001: [['raw_0', 'number']], 1: [['raw_1', 'boolean']], 2: [['raw_2', 'number']] });
  assert.deepEqual(plan.points.map(p => [p.property, p.source]), [['voltage', 'raw_0'], ['voltageKv', 'raw_0'], ['breaker', 'raw_1'], ['state', 'raw_2']]);
  assert.throws(() => buildIec104Plan([point('1', 'a'), point('0', 'b')], 't'), /点位第 2 行（b）：.*信息对象地址/);
  assert.throws(() => buildIec104Plan([point('1', 'name', 'string')], 't'), /点位第 1 行（name）：.*数值或布尔/);
  assert.throws(() => buildIec104Plan([point('1', 'flag', 'boolean', { scale: 2 })], 't'), /布尔点位不支持/);
});
