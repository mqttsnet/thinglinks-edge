import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { transformScript, opcuaTransformScript } from './transform.ts';

const point = (over: Record<string, unknown> = {}) => ({
  source: 'temperature',
  property: 'temp',
  dataType: 'number',
  scale: 1,
  offset: 0,
  ...over,
});
function run(format: string, payload: unknown, points = [point()]) {
  const errors: string[] = [];
  const script = transformScript({ format, points, nodeId: 'plc-1', serviceCode: 'env' });
  const result = runInNewContext(`(function(msg,node){${script}})(msg,node)`, {
    msg: { payload },
    Buffer,
    node: { error: (s: string) => errors.push(s) },
  });
  return { result, errors };
}
test('JSON maps nested properties, scaling and explicit cloud identity', () => {
  const r = run('json', Buffer.from('{"measure":{"temperature":250},"ok":true}'), [
    point({ source: 'measure.temperature', scale: 0.1 }),
    point({ source: 'ok', property: 'running', dataType: 'boolean' }),
  ]);
  assert.equal(r.errors.length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(r.result.payload)), { temp: 25, running: true });
  assert.equal(r.result.nodeId, 'plc-1');
  assert.equal(r.result.serviceId, 'env');
});
test('binary and Modbus word decoding support signed and float byte orders', () => {
  assert.equal(
    run('binary', Buffer.from([0xff, 0xfe]), [point({ source: '0', dataType: 'int16be' })]).result.payload
      .temp,
    -2,
  );
  assert.equal(
    run('registers', [0x41c8, 0x0000], [point({ source: '0', dataType: 'float32be' })]).result.payload.temp,
    25,
  );
  assert.equal(
    run('registers', [0, 0x41c8], [point({ source: '0', dataType: 'float32swap' })]).result.payload.temp,
    25,
  );
});
test('missing, malformed, short and non-finite data never produce an uplink', () => {
  for (const r of [
    run('json', '{bad'),
    run('json', {}),
    run('json', { temperature: '' }),
    run('json', { temperature: Infinity }),
    run('binary', Buffer.from([1]), [point({ source: '0', dataType: 'uint16be' })]),
    run('json', { temperature: 'false' }, [point({ dataType: 'boolean' })]),
  ]) {
    assert.equal(r.result, null);
    assert.equal(r.errors.length, 1);
  }
});
test('parameter text cannot inject executable code', () => {
  const key = 'x";throw new Error("injected");//';
  const r = run('json', { [key]: 5 }, [point({ source: key })]);
  assert.equal(r.result.payload.temp, 5);
  assert.equal(r.errors.length, 0);
});

test('OPC UA requires observed Good quality and maps each variable independently', () => {
  const script = opcuaTransformScript('plc-1', 'env', [
    point({ source: 'ns=2;s=Temperature', dataType: 'Double' }),
    point({ source: 'ns=2;s=Running', property: 'running', dataType: 'Boolean' }),
  ]);
  const runOpc = (msg: Record<string, unknown>) =>
    runInNewContext(`(function(msg,node){${script}})(msg,node)`, { msg, Buffer, node: { error: () => {} } });
  assert.equal(
    runOpc({ topic: 'ns=2;s=Temperature', payload: 25, statusCode: { value: 0 } }).payload.temp,
    25,
  );
  assert.equal(
    runOpc({ topic: 'ns=2;s=Running', payload: true, statusCode: { value: 0 } }).payload.running,
    true,
  );
  assert.equal(runOpc({ topic: 'ns=2;s=Temperature', payload: 25, statusCode: { value: 0x80000000 } }), null);
  assert.equal(runOpc({ topic: 'ns=2;s=Temperature', payload: 25 }), null);
});

test('unsafe integers never silently round during JSON parsing, conversion or scaling', () => {
  for (const r of [
    run('json', '{"temperature":9007199254740993}'),
    run('json', { temperature: '9007199254740993' }),
    run('json', { temperature: 9007199254740991 }, [point({ scale: 2 })]),
    run('json', '{"temperature":9007199254740993}', [point({ dataType: 'string' })]),
  ]) {
    assert.equal(r.result, null);
    assert.equal(r.errors.length, 1);
  }
  assert.equal(
    run('json', { temperature: '9007199254740993' }, [point({ dataType: 'string' })]).result.payload.temp,
    '9007199254740993',
  );
});

test('one sample maps repeated raw fields into independent services without splitting its Node-RED message', () => {
  const r = run('json', { temperature: 25, current: 8 }, [
    point({ property: 'value', serviceCode: 'environment' }),
    point({ property: 'value', serviceCode: 'power', source: 'current' }),
    point({ property: 'temperatureCopy', serviceCode: 'power', scale: 10 }),
  ]);
  assert.equal(r.errors.length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(r.result._tleServices)), [
    { serviceCode: 'environment', values: { value: 25 } },
    { serviceCode: 'power', values: { value: 8, temperatureCopy: 250 } },
  ]);
  assert.equal(Array.isArray(r.result), false);
  assert.equal(r.result.payload.__tlePresence, undefined);
});

test('single explicit service replaces the default while reserved incoming routing metadata is cleared', () => {
  const script = transformScript({ format: 'json', points: [point({ serviceCode: 'power' })], nodeId: 'plc-1', serviceCode: 'env' });
  const msg = { payload: { temperature: 9 }, _tleServices: [{ serviceCode: 'forged', values: { changed: 1 } }] };
  const r = runInNewContext(`(function(msg,node){${script}})(msg,node)`, { msg, Buffer, node: { error() {} } });
  assert.equal(r.serviceId, 'power');
  assert.equal(r.payload.temp, 9);
  assert.equal(r._tleServices, undefined);
});

test('one OPC UA variable notification may feed mappings in several services', () => {
  const script = opcuaTransformScript('plc-1', '', [
    point({ source: 'ns=2;s=Temperature', property: 'value', serviceCode: 'environment', dataType: 'Double' }),
    point({ source: 'ns=2;s=Temperature', property: 'value', serviceCode: 'alarm', dataType: 'Double', scale: 10 }),
  ]);
  const r = runInNewContext(`(function(msg,node){${script}})(msg,node)`, { msg: { payload: 25, topic: 'ns=2;s=Temperature', statusCode: { value: 0 } }, Buffer, node: { error() {} } });
  assert.deepEqual(JSON.parse(JSON.stringify(r._tleServices)), [
    { serviceCode: 'environment', values: { value: 25 } }, { serviceCode: 'alarm', values: { value: 250 } },
  ]);
});

test('scale and offset results drop binary floating-point tails without touching unscaled values', () => {
  const r = run('json', { a: 237, b: 1, c: 0.1 + 0.2, d: 123456789.123 }, [
    point({ source: 'a', property: 'a', scale: 0.1 }), point({ source: 'b', property: 'b', scale: 0.1, offset: 0.2 }),
    point({ source: 'c', property: 'c' }), point({ source: 'd', property: 'd', scale: 0.001 }),
  ]);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(JSON.parse(JSON.stringify(r.result.payload)), { a: 23.7, b: 0.3, c: 0.30000000000000004, d: 123456.789123 });
});

test('skipMissing drops only absent sources, still rejects bad values and needs at least one value', () => {
  const exec = (payload: unknown, points: Record<string, unknown>[], skipMissing?: boolean) => {
    const errors: string[] = [];
    const script = transformScript({ format: 'json', points, nodeId: 'ups-1', serviceCode: 'env', ...(skipMissing ? { skipMissing: true as const } : {}) });
    const result = runInNewContext(`(function(msg,node){${script}})(msg,node)`, { msg: { payload }, Buffer, node: { error: (s: string) => errors.push(s) } });
    return { result, errors };
  };
  const points = [point({ source: 'raw_0', property: 'charge' }), point({ source: 'raw_1', property: 'load' })];
  assert.equal(transformScript({ format: 'json', points, nodeId: 'a', serviceCode: 'b' }).includes('skipMissing'), true);
  assert.equal(transformScript({ format: 'json', points, nodeId: 'a', serviceCode: 'b' }).includes('"skipMissing"'), false);
  const partial = exec({ raw_0: 87 }, points, true);
  assert.deepEqual(partial.errors, []);
  assert.deepEqual(JSON.parse(JSON.stringify(partial.result.payload)), { charge: 87 });
  assert.match(exec({ raw_0: 87 }, points).errors[0]!, /缺少配置的源字段/);
  assert.match(exec({}, points, true).errors[0]!, /没有返回任何已配置的点位/);
  assert.match(exec({ raw_0: 'n/a' }, points, true).errors[0]!, /点位不是有限数值/);
  assert.match(exec({ __proto__: null, raw_0: 1 }, [point({ source: '__proto__', property: 'x' })], true).errors[0]!, /缺少配置的源字段/);
});

test('float32 sources report the shortest decimal that is the same float32; doubles stay untouched', () => {
  const real = Buffer.alloc(4); real.writeFloatBE(21.3, 0);
  const [hi, lo] = [real.readUInt16BE(0), real.readUInt16BE(2)];
  assert.equal(run('registers', [hi, lo], [point({ source: '0', dataType: 'float32be' })]).result.payload.temp, 21.3);
  assert.equal(run('registers', [lo, hi], [point({ source: '0', dataType: 'float32swap' })]).result.payload.temp, 21.3);
  const le = Buffer.alloc(4); le.writeFloatLE(-0.1, 0);
  assert.equal(run('binary', le, [point({ source: '0', dataType: 'float32le' })]).result.payload.temp, -0.1);
  assert.equal(run('registers', [hi, lo], [point({ source: '0', dataType: 'float32be', scale: 10 })]).result.payload.temp, 213);
  const json = run('json', { a: Math.fround(21.3), b: Math.fround(21.3), c: 0.1 + 0.2 }, [
    point({ source: 'a', property: 'a', float32: true }), point({ source: 'b', property: 'b' }), point({ source: 'c', property: 'c', float32: true }),
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(json.result.payload)), { a: 21.3, b: 21.299999237060547, c: 0.30000000000000004 });
});
