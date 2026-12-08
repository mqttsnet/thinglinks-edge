import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bacnetAddress, buildBacnetPlan, MAX_BACNET_REQUESTS } from './bacnet-address.ts';

const point = (source: string, property: string, dataType = 'number', extra: Record<string, unknown> = {}) =>
  ({ source, property, dataType, scale: 1, offset: 0, ...extra });

test('BACnet addresses accept abbreviations, standard names and numbers, defaulting to present-value', () => {
  assert.deepEqual(bacnetAddress('AI:1'), { objectType: 0, instance: 1, property: 85, kind: 'number', label: 'AI:1' });
  assert.deepEqual(bacnetAddress(' ai1 '), bacnetAddress('AI:1'));
  assert.deepEqual(bacnetAddress('analog-input:1/present-value'), bacnetAddress('AI:1'));
  assert.deepEqual(bacnetAddress('AV:7/status-flags'), { objectType: 2, instance: 7, property: 111, kind: 'number', label: 'AV:7/status-flags' });
  assert.equal(bacnetAddress('BV:3').kind, 'binary');
  assert.equal(bacnetAddress('MSV:2').objectType, 19);
  assert.equal(bacnetAddress('MV:2').label, 'MV:2');
  assert.equal(bacnetAddress('CSV:1').kind, 'string');
  assert.equal(bacnetAddress('BI:4/out-of-service').kind, 'boolean');
  assert.deepEqual(bacnetAddress('8:1234/77'), { objectType: 8, instance: 1234, property: 77, kind: 'string', label: 'DEV:1234/object-name' });
  assert.deepEqual(bacnetAddress('130:5/85'), { objectType: 130, instance: 5, property: 85, kind: 'any', label: '130:5' });
  assert.deepEqual(bacnetAddress('AI:1/5000'), { objectType: 0, instance: 1, property: 5000, kind: 'any', label: 'AI:1/5000' });
  assert.equal(bacnetAddress('AI:4194302').instance, 4194302);
  for (const bad of ['', 'AI', 'AI:', 'XX:1', 'AI:-1', 'AI:4194303', '1024:1', 'AI:1/foo', 'AI:1/4194304', 'AI:1/all', 'AI:1/8', 'AI:1/105', 'AI:1[2]', 7]) {
    assert.throws(() => bacnetAddress(bad), /BACnet/, String(bad));
  }
});

test('BACnet plan validates mapping types per property and batches properties object by object', () => {
  const plan = buildBacnetPlan([
    point('AI:1', 'temp', 'number', { scale: 0.1 }), point('BV:2', 'run', 'boolean'), point('AI:1/status-flags', 'flags'),
    point('AI:3', 'hum'), point('ai1', 'tempText', 'string'), point('AI:1', 'tempAgain'),
  ], 'telemetry', 2);
  assert.deepEqual(plan.requests.map(request => request.label), ['AI:1 等 2 个属性', 'BV:2 等 2 个属性']);
  // Same property and mapping type share one raw value; a different mapping type gets its own alias of the same read.
  assert.deepEqual(plan.requests.map(request => request.refs.map(ref => [ref.oid, ref.property, ref.aliases])), [
    [[1, 85, ['raw_0', 'raw_4']], [1, 111, ['raw_2']]],
    [[5 * 4194304 + 2, 85, ['raw_1']], [3, 85, ['raw_3']]],
  ]);
  assert.deepEqual(plan.points.map(entry => entry.source), ['raw_0', 'raw_1', 'raw_2', 'raw_3', 'raw_4', 'raw_0']);

  const reject = (source: string, dataType: string, pattern: RegExp, extra: Record<string, unknown> = {}) =>
    assert.throws(() => buildBacnetPlan([point('AI:9', 'ok'), point(source, 'bad', dataType, extra)], 't', 16), pattern);
  reject('AI:1', 'boolean', /点位第 2 行（bad）.*数值属性/);
  reject('BI:1/out-of-service', 'number', /点位第 2 行（bad）.*布尔/);
  reject('CSV:1', 'number', /点位第 2 行（bad）.*文本/);
  reject('BV:1', 'boolean', /倍率或偏移/, { scale: 2 });
  reject('XX:1', 'number', /点位第 2 行（bad）.*BACnet/);
  assert.doesNotThrow(() => buildBacnetPlan([point('BV:1', 'a', 'number'), point('BV:2', 'b', 'string'), point('130:1/85', 'c', 'boolean')], 't', 16));
  for (const batch of [0, 51, 1.5]) assert.throws(() => buildBacnetPlan([point('AI:1', 'a')], 't', batch), /每次请求/);
  const many = Array.from({ length: MAX_BACNET_REQUESTS + 1 }, (_, i) => point(`AI:${i}`, `p${i}`));
  assert.throws(() => buildBacnetPlan(many, 't', 1), /65 个请求/);
});
