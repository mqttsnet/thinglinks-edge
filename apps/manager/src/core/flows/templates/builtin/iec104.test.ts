import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { iec104Recipe } from './iec104.ts';
import { getBuiltinTemplate, renderBuiltinTemplate } from '../catalog.ts';
import { getProtocol } from '../../../protocols/catalog.ts';
import { observationScript } from '../presence-observation.ts';

const point = (source: string, property: string, dataType = 'number', scale = 1) => ({ source, property, dataType, scale, offset: 0 });
type Flows = NonNullable<ReturnType<typeof renderBuiltinTemplate>>['flows'];
const byId = (flows: Flows, id: string) => flows.find(node => node.id === id)!;
const station = (values: Record<string, unknown> = {}) => renderBuiltinTemplate(iec104Recipe.id, {
  nodeId: 'rtu-01', serviceCode: 'telemetry', host: 'rtu.local', points: [point('1001', 'voltage')], ...values })!;

test('IEC 104 renders a persistent core TCP connection driven by the controlling-station state machine', () => {
  const { flows, requirements } = station({ port: 2405, commonAddress: 7, interval: 2, timeoutMs: 10000, testInterval: 30, giInterval: 300, counterInterval: 900 });
  const transport = byId(flows, 'transport'), client = byId(flows, 'iec104-client');
  assert.deepEqual([transport.type, transport.server, transport.port, transport.out, transport.ret], ['tcp request', 'rtu.local', '2405', 'sit', 'buffer']);
  assert.deepEqual(transport.wires, [['iec104-client']]);
  assert.deepEqual(client.wires, [['transport'], ['decode']]);
  assert.match(String(client.initialize), /__tleIec104=/); assert.match(String(client.finalize), /delete globalThis.__tleIec104/);
  assert.match(String(client.func), /const cfg=\{"commonAddress":7,"t1Ms":10000,"t3Ms":30000,"giMs":300000,"ciMs":900000,"objects":\{"1001":\[\["raw_0","number"\]\]\}\}/);
  assert.equal(byId(flows, 'iec104-poll').repeat, '2');
  assert.deepEqual(byId(flows, 'iec104-poll').props, [{ p: '_tleIec104Poll', v: 'true', vt: 'bool' }]);
  assert.deepEqual([byId(flows, 'transport-errors').scope, byId(flows, 'transport-status').scope], [['transport'], ['transport']]);
  assert.equal(byId(flows, 'device').address, 'rtu.local:2405');
  assert.deepEqual(requirements?.map(r => r.module), ['@mqttsnet/thinglinks-edge-nodes']);
  const presenceCatch = flows.find(node => node.type === 'catch' && !['transport-errors', 'errors'].includes(String(node.id)) && (node.scope as string[] | null)?.includes('iec104-client'));
  assert.ok(presenceCatch, 'presence observes the state machine, not the raw socket');
  const defaults = station();
  assert.equal(byId(defaults.flows, 'transport').port, '2404');
  assert.match(String(byId(defaults.flows, 'iec104-client').func), /"commonAddress":1,"t1Ms":15000,"t3Ms":20000,"giMs":600000,"ciMs":0/);
});

test('IEC 104 validates the station, common address, timers and point table before deployment', () => {
  assert.throws(() => station({ host: '' }), /不能为空/);
  assert.throws(() => station({ commonAddress: 65535 }), /公共地址/);
  assert.throws(() => station({ timeoutMs: 500 }), /t1|超时/);
  assert.throws(() => station({ points: [point('1001', 'a'), point('x', 'b')] }), /第 2 行.*信息对象地址/);
  assert.throws(() => station({ points: [point('1001', 'name', 'string')] }), /第 1 行.*数据类型/);
});

test('one IEC 104 interrogation decodes through the shared transform with presence prefixes', () => {
  const { flows } = station({ points: [point('1001', 'voltageKv', 'number', 0.001), point('1', 'breaker', 'boolean')] });
  const client = byId(flows, 'iec104-client'), decode = byId(flows, 'decode');
  const errors: string[] = [];
  const context = createContext({ Buffer, Date, setTimeout: () => 1, clearTimeout: () => undefined, node: { error: (s: string) => errors.push(s), warn() {}, status() {}, send() {} } });
  runInContext(`(function(){${String(client.initialize)}})()`, context);
  const run = (msg: Record<string, unknown>) => { context.msg = msg; return runInContext(`(function(msg){${String(client.func)}})(msg)`, context); };
  run({ _tleIec104Poll: true });
  run({ payload: Buffer.from([0x68, 4, 0x0b, 0, 0, 0]) });
  const float = Buffer.alloc(4); float.writeFloatLE(10500);
  run({ payload: Buffer.concat([
    Buffer.from([0x68, 14, 0, 0, 2, 0, 100, 1, 7, 0, 1, 0, 0, 0, 0, 20]),
    Buffer.from([0x68, 18, 2, 0, 2, 0, 13, 1, 20, 0, 1, 0, 0xe9, 0x03, 0, ...float, 0]),
    Buffer.from([0x68, 14, 4, 0, 2, 0, 1, 1, 20, 0, 1, 0, 1, 0, 0, 1]),
  ]) });
  const sample = run({ _tleIec104Poll: true })[1];
  const decoded = runInContext(`(function(msg,node){${String(decode.func)}})(msg,node)`, createContext({ msg: { payload: JSON.parse(JSON.stringify(sample.payload)) }, Buffer, node: { error: (s: string) => errors.push(s) } }));
  assert.deepEqual(JSON.parse(JSON.stringify(decoded.payload)), { voltageKv: 10.5, breaker: true });
  assert.deepEqual(errors, []);
  const observe = (message: string) => runInContext(`(function(msg){${observationScript('iec104')}})(msg)`, createContext({ msg: { error: { message } } }));
  assert.deepEqual(JSON.parse(JSON.stringify(observe('IEC104_ERROR: 总召唤被子站否定确认'))), { reachable: true });
  for (const code of ['IEC104_TIMEOUT', 'IEC104_RESPONSE', 'IEC104_CONNECT_FAILED']) assert.deepEqual(JSON.parse(JSON.stringify(observe(`${code}: x`))), { unavailable: 'candidate', consecutive: true });
  assert.deepEqual(JSON.parse(JSON.stringify(observe('x IEC104_TIMEOUT: y'))), {});
});

test('IEC 104 is a core-node power protocol in the catalogue, with the preview template disabled and control off', () => {
  const protocol = getProtocol('iec104')!;
  assert.equal(protocol.status, 'available'); assert.equal(protocol.category, 'power');
  assert.deepEqual(protocol.requirements, []); assert.deepEqual(protocol.builtinNodeTypes, ['tcp request']);
  assert.equal(iec104Recipe.controlSupported, false);
  assert.equal(iec104Recipe.category, 'power');
  assert.equal(getBuiltinTemplate(iec104Recipe.id)?.flows.find(node => node.type === 'tab')?.disabled, true);
});
