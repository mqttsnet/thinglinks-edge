import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCoapPlan, coapSource, MAX_COAP_RESOURCES } from './coap-address.ts';

const point = (source: string, property: string, dataType = 'number') => ({ source, property, dataType, scale: 1, offset: 0 });

test('sources name a resource path, an optional query and an optional JSON path', () => {
  assert.deepEqual(coapSource('/temp'), { resource: '/temp', path: ['temp'], query: [], field: [] });
  assert.deepEqual(coapSource(' sensors/env?unit=c&full #data.humidity '), { resource: '/sensors/env?unit=c&full', path: ['sensors', 'env'], query: ['unit=c', 'full'], field: ['data', 'humidity'] });
  assert.deepEqual(coapSource('/a%20b/%E6%B8%A9#v').path, ['a b', '温']);
  for (const [source, message] of [
    ['', /资源路径/], ['/', /资源路径/], ['/a//b', /空的路径段/], ['/a/../b', /\.\./], ['coap://host/a', /只填写路径/], ['/a#', /JSON 路径/],
    ['/a#x..y', /JSON 路径/], ['/a#__proto__', /JSON 路径/], ['/' + 'x'.repeat(256), /255 字节/], ['/a%zz', /编码/], ['/a?', /查询/],
  ] as const) assert.throws(() => coapSource(source), message, source);
});

test('plan reads each resource once in table order and names rows in errors', () => {
  const plan = buildCoapPlan([point('/env#temperature', 'temp'), point('/power', 'watts'), point('/env#humidity', 'hum'), point('/env#temperature', 'tempText', 'string')], 't');
  assert.deepEqual(plan.resources.map(r => [r.resource, r.path, r.reads]), [
    ['/env', ['env'], [['raw_0', ['temperature']], ['raw_2', ['humidity']], ['raw_3', ['temperature']]]],
    ['/power', ['power'], [['raw_1', []]]]]);
  assert.deepEqual(plan.points.map(p => [p.property, p.source]), [['temp', 'raw_0'], ['watts', 'raw_1'], ['hum', 'raw_2'], ['tempText', 'raw_3']]);
  assert.throws(() => buildCoapPlan([point('/a', 'a'), point('http://x/b', 'b')], 't'), /点位第 2 行（b）：.*只填写路径/);
  const many = Array.from({ length: MAX_COAP_RESOURCES + 1 }, (_, i) => point(`/r${i}`, `p${i}`));
  assert.throws(() => buildCoapPlan(many, 't'), /超过 32 个/);
});
