import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { coapRecipe } from './coap.ts';
import { getBuiltinTemplate, renderBuiltinTemplate } from '../catalog.ts';
import { getProtocol } from '../../../protocols/catalog.ts';
import { observationScript } from '../presence-observation.ts';

const point = (source: string, property: string, dataType = 'number', scale = 1) => ({ source, property, dataType, scale, offset: 0 });
type Flows = NonNullable<ReturnType<typeof renderBuiltinTemplate>>['flows'];
const byId = (flows: Flows, id: string) => flows.find(node => node.id === id)!;
const coap = (values: Record<string, unknown> = {}) =>
  renderBuiltinTemplate(coapRecipe.id, { nodeId: 'env-01', serviceCode: 'telemetry', host: '192.0.2.70', points: [point('/env#temperature', 'temp')], ...values })!;

test('CoAP renders core UDP nodes driven by the request state machine, without third-party nodes', () => {
  const { flows, requirements } = coap({ port: 5685, localPort: 56900, interval: 5, timeoutMs: 3000 });
  const out = byId(flows, 'transport'), receiver = byId(flows, 'receiver'), client = byId(flows, 'coap-client');
  assert.deepEqual([out.type, out.addr, out.port, out.outport, out.ipv], ['udp out', '192.0.2.70', '5685', '56900', 'udp4']);
  assert.deepEqual([receiver.type, receiver.port, receiver.datatype, receiver.wires], ['udp in', '56900', 'buffer', [['coap-client']]]);
  assert.deepEqual(client.wires, [['transport'], ['decode']]);
  assert.match(String(client.initialize), /__tleCoap=/); assert.match(String(client.finalize), /delete globalThis.__tleCoap/);
  assert.match(String(client.func), /"host":"192.0.2.70","timeoutMs":3000,"resources":\[\{"resource":"\/env","path":\["env"\]/);
  assert.deepEqual(byId(flows, 'coap-poll').props, [{ p: '_tleCoapPoll', v: 'true', vt: 'bool' }]);
  assert.equal(byId(flows, 'coap-poll').repeat, '5');
  assert.deepEqual([byId(flows, 'transport-errors').scope, byId(flows, 'transport-errors').wires], [['transport'], [['coap-client']]]);
  assert.equal(byId(flows, 'device').address, 'coap://192.0.2.70:5685');
  assert.deepEqual(requirements?.map(r => r.module), ['@mqttsnet/thinglinks-edge-nodes']);
  assert.equal(flows.some(node => /coap/i.test(String(node.type))), false);
  const presenceCatch = flows.find(node => node.type === 'catch' && node.id !== 'transport-errors' && node.id !== 'errors' && (node.scope as string[] | null)?.includes('coap-client'));
  assert.ok(presenceCatch, 'presence observes the state machine, not the raw socket');
  assert.deepEqual([byId(coap().flows, 'transport').port, byId(coap().flows, 'receiver').port], ['5683', '56830']);
});

test('CoAP validates the device address, ports, timeout and resource paths before deployment', () => {
  for (const host of ['env.local', '192.0.2.500', '::1']) assert.throws(() => coap({ host }), /IPv4/);
  assert.throws(() => coap({ host: '' }), /不能为空/);
  assert.throws(() => coap({ localPort: 80 }), /本地 UDP 端口/);
  assert.throws(() => coap({ timeoutMs: 100 }), /超时/);
  assert.throws(() => coap({ points: [point('/a', 'a'), point('coap://192.0.2.70/b', 'b')] }), /第 2 行.*只填写路径/);
});

test('one CoAP round decodes through the shared transform with partial results and presence prefixes', () => {
  const { flows } = coap({ points: [point('/env#temperature', 'temp', 'number', 0.1), point('/env#on', 'on', 'boolean'), point('/missing', 'missing'), point('/power', 'watts')] });
  const client = byId(flows, 'coap-client'), decode = byId(flows, 'decode');
  const errors: string[] = [];
  const context = createContext({ Buffer, Math, setTimeout: () => 1, clearTimeout: () => undefined, node: { error: (s: string) => errors.push(s), send() {}, status() {} } });
  runInContext(`(function(){${String(client.initialize)}})()`, context);
  const run = (msg: Record<string, unknown>) => { context.msg = msg; return runInContext(`(function(msg){${String(client.func)}})(msg)`, context); };
  const answer = (request: Buffer, code: number, payload?: string, format?: number) => {
    const head = Buffer.from([0x60 | 4, code, request[2]!, request[3]!, ...request.subarray(4, 8)]);
    const options = format === undefined ? [] : format === 0 ? [0xc0] : [0xc1, format];
    return run({ ip: '192.0.2.70', port: 5683, payload: Buffer.concat([head, Buffer.from(options), payload === undefined ? Buffer.alloc(0) : Buffer.from([0xff, ...Buffer.from(payload)])]) });
  };
  let out = run({ _tleCoapPoll: true });
  out = answer(out[0].payload, 0x45, '{"temperature":215,"on":1}', 50);
  out = answer(out[0].payload, 0x84);
  const sample = answer(out[0].payload, 0x45, '1520', 0)[1];
  assert.match(errors[0]!, /^COAP_ERROR: 1 项读取失败：\/missing 返回 4\.04/);
  const decoded = runInContext(`(function(msg,node){${String(decode.func)}})(msg,node)`, createContext({ msg: { payload: JSON.parse(JSON.stringify(sample.payload)) }, Buffer, node: { error: (s: string) => errors.push(s) } }));
  assert.deepEqual(JSON.parse(JSON.stringify(decoded.payload)), { temp: 21.5, on: true, watts: 1520 });
  assert.equal(errors.length, 1);
  const observe = (message: string) => runInContext(`(function(msg){${observationScript('coap')}})(msg)`, createContext({ msg: { error: { message } } }));
  assert.deepEqual(JSON.parse(JSON.stringify(observe(errors[0]!))), { reachable: true });
  for (const code of ['COAP_TIMEOUT', 'COAP_RESPONSE', 'COAP_SEND_FAILED']) assert.deepEqual(JSON.parse(JSON.stringify(observe(`${code}: x`))), { unavailable: 'candidate', consecutive: true });
  assert.deepEqual(JSON.parse(JSON.stringify(observe('x COAP_TIMEOUT: y'))), {});
});

test('CoAP is a core-node network protocol in the catalogue, with the preview template disabled and control off', () => {
  const protocol = getProtocol('coap')!;
  assert.equal(protocol.status, 'available'); assert.equal(protocol.category, 'network');
  assert.deepEqual(protocol.requirements, []); assert.deepEqual(protocol.builtinNodeTypes, ['udp in', 'udp out']);
  assert.equal(coapRecipe.controlSupported, false);
  assert.equal(getBuiltinTemplate(coapRecipe.id)?.flows.find(node => node.type === 'tab')?.disabled, true);
});
