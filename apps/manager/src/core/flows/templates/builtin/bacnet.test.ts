import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { bacnetRecipe } from './bacnet.ts';
import { getBuiltinTemplate, renderBuiltinTemplate } from '../catalog.ts';
import { getProtocol } from '../../../protocols/catalog.ts';
import { observationScript } from '../presence-observation.ts';

const point = (source: string, property: string, dataType = 'number', scale = 1) => ({ source, property, dataType, scale, offset: 0 });
type Flows = NonNullable<ReturnType<typeof renderBuiltinTemplate>>['flows'];
const byId = (flows: Flows, id: string) => flows.find(node => node.id === id)!;
const bacnet = (values: Record<string, unknown> = {}) =>
  renderBuiltinTemplate(bacnetRecipe.id, { nodeId: 'ahu-01', serviceCode: 'telemetry', host: '192.0.2.60', points: [point('AI:1', 'supplyTemp')], ...values })!;

test('BACnet/IP renders core UDP nodes driven by the read state machine, without third-party nodes', () => {
  const { flows, requirements } = bacnet({ port: 47809, localPort: 47810, interval: 5, timeoutMs: 1500, batchSize: 8 });
  const out = byId(flows, 'transport'), receiver = byId(flows, 'receiver'), client = byId(flows, 'bacnet-client');
  assert.deepEqual([out.type, out.addr, out.port, out.outport, out.ipv], ['udp out', '192.0.2.60', '47809', '47810', 'udp4']);
  assert.deepEqual([receiver.type, receiver.port, receiver.datatype, receiver.wires], ['udp in', '47810', 'buffer', [['bacnet-client']]]);
  assert.deepEqual(client.wires, [['transport'], ['decode']]);
  assert.match(String(client.initialize), /__tleBacnetPoll=/); assert.match(String(client.finalize), /delete globalThis.__tleBacnetPoll/);
  assert.match(String(client.func), /"host":"192.0.2.60","timeoutMs":1500/);
  assert.match(String(client.func), /"rpm":"0c000000011e09551f"/);
  assert.equal(byId(flows, 'bacnet-poll').repeat, '5');
  assert.deepEqual(byId(flows, 'bacnet-poll').props, [{ p: '_tleBacnetPoll', v: 'true', vt: 'bool' }]);
  assert.deepEqual([byId(flows, 'transport-errors').scope, byId(flows, 'transport-errors').wires], [['transport'], [['bacnet-client']]]);
  assert.equal(byId(flows, 'device').address, '192.0.2.60:47809');
  assert.deepEqual(requirements?.map(r => r.module), ['@mqttsnet/thinglinks-edge-nodes']);
  assert.equal(flows.some(node => /bacnet/i.test(String(node.type))), false);
  const presenceCatch = flows.find(node => node.type === 'catch' && node.id !== 'transport-errors' && node.id !== 'errors' && (node.scope as string[] | null)?.includes('bacnet-client'));
  assert.ok(presenceCatch, 'presence observes the state machine, not the raw socket');
  assert.equal(byId(bacnet().flows, 'receiver').port, '47808', 'replies default to the standard BACnet/IP port');
});

test('BACnet/IP validates the device address, ports, batch size and point table before deployment', () => {
  for (const host of ['ahu.local', '192.0.2.500', '::1']) assert.throws(() => bacnet({ host }), /IPv4/);
  assert.throws(() => bacnet({ host: '' }), /不能为空/);
  assert.throws(() => bacnet({ localPort: 80 }), /本地 UDP 端口/);
  assert.throws(() => bacnet({ batchSize: 0 }), /每次请求/);
  assert.throws(() => bacnet({ points: [point('AI:1', 'a'), point('AI:2/all', 'b')] }), /第 2 行.*BACnet/);
  assert.throws(() => bacnet({ points: [point('AI:1', 'a', 'boolean')] }), /第 1 行.*数值属性/);
});

test('one BACnet round decodes through the shared transform with partial results and presence prefixes', () => {
  const { flows } = bacnet({ points: [point('AI:1', 'supplyTemp', 'number', 0.1), point('BV:2', 'fanOn', 'boolean'), point('AI:9', 'missing')] });
  const client = byId(flows, 'bacnet-client'), decode = byId(flows, 'decode');
  const errors: string[] = [], sent: Buffer[] = [];
  const context = createContext({ Buffer, setTimeout: () => 1, clearTimeout: () => undefined, node: { error: (s: string) => errors.push(s), warn() {}, status() {} } });
  runInContext(`(function(){${String(client.initialize)}})()`, context);
  const run = (msg: Record<string, unknown>) => { context.msg = msg; return runInContext(`(function(msg){${String(client.func)}})(msg)`, context); };
  const request = run({ _tleBacnetPoll: true })[0].payload as Buffer;
  sent.push(request);
  const apdu = Buffer.concat([Buffer.from([0x30, request[8]!, 0x0e]), Buffer.from(
    '0c000000011e29554e4443e680004f1f' + '0c014000021e29554e91014f1f' + '0c000000091e29555e910191205f1f', 'hex')]);
  const frame = Buffer.concat([Buffer.from([0x81, 0x0a, 0, 0, 0x01, 0x00]), apdu]);
  frame.writeUInt16BE(frame.length, 2);
  const sample = run({ payload: frame, ip: '192.0.2.60', port: 47808 })[1];
  assert.match(errors[0]!, /^BACNET_ERROR: 1 个属性读取失败：AI:9（object\/unknown-property）/);
  const decoded = runInContext(`(function(msg,node){${String(decode.func)}})(msg,node)`, createContext({ msg: { payload: JSON.parse(JSON.stringify(sample.payload)) }, Buffer, node: { error: (s: string) => errors.push(s) } }));
  assert.deepEqual(JSON.parse(JSON.stringify(decoded.payload)), { supplyTemp: 46.1, fanOn: true });
  assert.equal(errors.length, 1);
  const observe = (message: string) => runInContext(`(function(msg){${observationScript('bacnet')}})(msg)`, createContext({ msg: { error: { message } } }));
  assert.deepEqual(JSON.parse(JSON.stringify(observe(errors[0]!))), { reachable: true });
  for (const code of ['BACNET_TIMEOUT', 'BACNET_RESPONSE', 'BACNET_SEND_FAILED']) assert.deepEqual(JSON.parse(JSON.stringify(observe(`${code}: x`))), { unavailable: 'candidate', consecutive: true });
  assert.deepEqual(JSON.parse(JSON.stringify(observe('x BACNET_TIMEOUT: y'))), {});
});

test('BACnet/IP is a core-node building protocol in the catalogue, with the preview template disabled and control off', () => {
  const protocol = getProtocol('bacnet')!;
  assert.equal(protocol.status, 'available'); assert.equal(protocol.category, 'building');
  assert.deepEqual(protocol.requirements, []); assert.deepEqual(protocol.builtinNodeTypes, ['udp in', 'udp out']);
  assert.equal(bacnetRecipe.controlSupported, false);
  assert.equal(bacnetRecipe.category, 'building');
  assert.equal(getBuiltinTemplate(bacnetRecipe.id)?.flows.find(node => node.type === 'tab')?.disabled, true);
});
