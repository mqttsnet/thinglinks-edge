import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { finsRecipe, mcRecipe } from './plc.ts';
import { getBuiltinTemplate, renderBuiltinTemplate } from '../catalog.ts';
import { getProtocol } from '../../../protocols/catalog.ts';
import { observationScript } from '../presence-observation.ts';

const point = (source: string, property: string, dataType = 'number', scale = 1) => ({ source, property, dataType, scale, offset: 0 });
type Flows = NonNullable<ReturnType<typeof renderBuiltinTemplate>>['flows'];
const byId = (flows: Flows, id: string) => flows.find(node => node.id === id)!;
const mc = (values: Record<string, unknown> = {}) =>
  renderBuiltinTemplate(mcRecipe.id, { nodeId: 'press-01', serviceCode: 'telemetry', host: '192.0.2.40', points: [point('D100', 'pressure', 'number', 0.1)], ...values })!;
const fins = (values: Record<string, unknown> = {}) =>
  renderBuiltinTemplate(finsRecipe.id, { nodeId: 'oven-01', serviceCode: 'telemetry', host: '192.0.2.50', points: [point('D100', 'temp')], ...values })!;

test('MC renders one persistent core TCP connection driven by the read state machine, without third-party nodes', () => {
  const { flows, requirements } = mc({ port: 5002, interval: 2, timeoutMs: 1500 });
  const transport = byId(flows, 'transport');
  assert.deepEqual([transport.type, transport.server, transport.port, transport.out, transport.ret, transport.tls], ['tcp request', '192.0.2.40', '5002', 'sit', 'buffer', '']);
  assert.deepEqual(transport.wires, [['plc-client']]);
  const client = byId(flows, 'plc-client');
  assert.deepEqual(client.wires, [['transport'], ['decode']]);
  assert.match(String(client.initialize), /__tlePlcPoll=/); assert.match(String(client.finalize), /delete globalThis.__tlePlcPoll/);
  assert.equal(byId(flows, 'plc-poll').repeat, '2');
  assert.deepEqual(byId(flows, 'plc-poll').props, [{ p: '_tlePlcPoll', v: 'true', vt: 'bool' }]);
  assert.deepEqual(byId(flows, 'transport-errors').scope, ['transport']);
  assert.deepEqual(byId(flows, 'transport-errors').wires, [['plc-client']]);
  assert.deepEqual([byId(flows, 'transport-status').type, byId(flows, 'transport-status').scope, byId(flows, 'transport-status').wires], ['status', ['transport'], [['plc-client']]]);
  assert.equal(byId(flows, 'device').address, '192.0.2.40:5002');
  assert.deepEqual(requirements?.map(r => r.module), ['@mqttsnet/thinglinks-edge-nodes']);
  assert.equal(flows.some(node => /^MC |mcprotocol|fins/i.test(String(node.type))), false);
  const presenceCatch = flows.find(node => node.type === 'catch' && node.id !== 'transport-errors' && node.id !== 'errors' && (node.scope as string[] | null)?.includes('plc-client'));
  assert.ok(presenceCatch, 'presence observes the state machine, not the raw socket');
  assert.match(String(client.func), /"frame":"500000ffff03000c000600010400006400/);
});

test('MC series only changes X/Y numbering; FINS requires an IPv4 literal and a distinct local reply port', () => {
  assert.match(String(byId(mc({ series: 'fx5', points: [point('X17', 'door', 'boolean')] }).flows, 'plc-client').func), /"start":0,"words":1/);
  assert.throws(() => mc({ series: 'fx5', points: [point('X18', 'door', 'boolean')] }), /八进制/);
  assert.throws(() => mc({ series: 'a' }), /系列/);
  assert.throws(() => mc({ points: [point('D100', 'x'), point('M0', 'y')] }), /第 2 行/);
  const { flows } = fins({ port: 9601, localPort: 9700, destinationNode: 10, sourceNode: 25 });
  const out = byId(flows, 'transport'), receiver = byId(flows, 'receiver');
  assert.deepEqual([out.type, out.addr, out.port, out.outport, out.ipv], ['udp out', '192.0.2.50', '9601', '9700', 'udp4']);
  assert.deepEqual([receiver.type, receiver.port, receiver.datatype, receiver.wires], ['udp in', '9700', 'buffer', [['plc-client']]]);
  assert.equal(flows.some(node => node.id === 'transport-status'), false, 'UDP has no connection to watch');
  assert.match(String(byId(flows, 'plc-client').func), /"family":"fins","host":"192.0.2.50"/);
  assert.match(String(byId(flows, 'plc-client').func), /"frame":"800002000a00001900000101820064000001"/);
  for (const host of ['plc.local', '192.0.2.500', '::1']) assert.throws(() => fins({ host }), /IPv4/);
  assert.throws(() => fins({ sourceNode: 255 }), /本机节点号/);
});

test('one MC round decodes through the shared transform with partial blocks and presence prefixes', () => {
  const { flows } = mc({ points: [point('D100', 'pressure', 'number', 0.1), point('D500,STR4', 'batch', 'string'), point('M3', 'running', 'boolean')] });
  const client = byId(flows, 'plc-client'), decode = byId(flows, 'decode');
  const errors: string[] = [];
  const context = createContext({ Buffer, setTimeout: () => 1, clearTimeout: () => undefined, node: { error: (s: string) => errors.push(s), send() {}, status() {} } });
  runInContext(`(function(){${String(client.initialize)}})()`, context);
  const run = (msg: Record<string, unknown>) => { context.msg = msg; return runInContext(`(function(msg){${String(client.func)}})(msg)`, context); };
  const reply = (data: Buffer, end = 0) => { const f = Buffer.alloc(11 + data.length); f.writeUInt16BE(0xd000, 0); f.writeUInt16LE(2 + data.length, 7); f.writeUInt16LE(end, 9); data.copy(f, 11); return f; };
  run({ _tlePlcPoll: true });
  const pressure = Buffer.alloc(2); pressure.writeInt16LE(2301, 0);
  run({ payload: reply(pressure) });
  run({ payload: reply(Buffer.alloc(9), 0xc056) });
  const bits = Buffer.alloc(2); bits.writeUInt16LE(1 << 3, 0);
  const sample = run({ payload: reply(bits) })[1];
  assert.match(errors[0]!, /^PLC_END_CODE: 读取块 D500×2 返回结束代码 0xC056/);
  const decoded = runInContext(`(function(msg,node){${String(decode.func)}})(msg,node)`, createContext({ msg: { payload: JSON.parse(JSON.stringify(sample.payload)) }, Buffer, node: { error: (s: string) => errors.push(s) } }));
  assert.deepEqual(JSON.parse(JSON.stringify(decoded.payload)), { pressure: 230.1, running: true });
  assert.equal(errors.length, 1);
  const observe = (message: string) => runInContext(`(function(msg){${observationScript('plc-poll')}})(msg)`, createContext({ msg: { error: { message } } }));
  assert.deepEqual(JSON.parse(JSON.stringify(observe(errors[0]!))), { reachable: true });
  for (const code of ['PLC_TIMEOUT', 'PLC_RESPONSE', 'PLC_CONNECT_FAILED']) assert.deepEqual(JSON.parse(JSON.stringify(observe(`${code}: x`))), { unavailable: 'candidate', consecutive: true });
  assert.deepEqual(JSON.parse(JSON.stringify(observe('x PLC_TIMEOUT: y'))), {});
});

test('MC and FINS are core-node protocols in the catalogue, with preview templates disabled and control off', () => {
  for (const [id, types] of [['mc', ['tcp request']], ['fins', ['udp in', 'udp out']]] as const) {
    const protocol = getProtocol(id)!;
    assert.equal(protocol.status, 'available'); assert.equal(protocol.category, 'industrial');
    assert.deepEqual(protocol.requirements, []); assert.deepEqual(protocol.builtinNodeTypes, types);
  }
  for (const recipe of [mcRecipe, finsRecipe]) {
    assert.equal(recipe.controlSupported, false);
    assert.equal(getBuiltinTemplate(recipe.id)?.flows.find(node => node.type === 'tab')?.disabled, true);
  }
});
