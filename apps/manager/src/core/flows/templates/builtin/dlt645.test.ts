import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { dlt645Recipe } from './dlt645.ts';
import { getBuiltinTemplate, renderBuiltinTemplate } from '../catalog.ts';
import { getProtocol } from '../../../protocols/catalog.ts';
import { observationScript } from '../presence-observation.ts';

const point = (source: string, property: string, scale = 1) => ({ source, property, dataType: 'number', scale, offset: 0 });
type Flows = NonNullable<ReturnType<typeof renderBuiltinTemplate>>['flows'];
const byId = (flows: Flows, id: string) => flows.find(node => node.id === id)!;
const meter = (values: Record<string, unknown> = {}) => renderBuiltinTemplate(dlt645Recipe.id, {
  nodeId: 'meter-01', serviceCode: 'telemetry', host: 'serial-gw', meterAddress: '201912000123', points: [point('00010000', 'energy')], ...values })!;

test('DL/T 645 renders a core TCP connection to the serial server driven by the read state machine', () => {
  const { flows, requirements } = meter({ port: 8899, interval: 10, timeoutMs: 1500, preamble: 2 });
  const transport = byId(flows, 'transport'), client = byId(flows, 'dlt645-client');
  assert.deepEqual([transport.type, transport.server, transport.port, transport.out, transport.ret], ['tcp request', 'serial-gw', '8899', 'sit', 'buffer']);
  assert.deepEqual(transport.wires, [['dlt645-client']]);
  assert.deepEqual(client.wires, [['transport'], ['decode']]);
  assert.match(String(client.initialize), /__tleDlt645Poll=/); assert.match(String(client.finalize), /delete globalThis.__tleDlt645Poll/);
  assert.match(String(client.func), /"timeoutMs":1500,"wildcard":false,"addressHex":"230100121920"/);
  assert.match(String(client.func), /"frame":"fefe68230100121920681104333334332116"/);
  assert.equal(byId(flows, 'dlt645-poll').repeat, '10');
  assert.deepEqual(byId(flows, 'dlt645-poll').props, [{ p: '_tleDlt645Poll', v: 'true', vt: 'bool' }]);
  assert.deepEqual([byId(flows, 'transport-errors').scope, byId(flows, 'transport-errors').wires], [['transport'], [['dlt645-client']]]);
  assert.deepEqual([byId(flows, 'transport-status').scope, byId(flows, 'transport-status').wires], [['transport'], [['dlt645-client']]]);
  assert.equal(byId(flows, 'device').address, 'serial-gw:8899');
  assert.deepEqual(requirements?.map(r => r.module), ['@mqttsnet/thinglinks-edge-nodes']);
  const presenceCatch = flows.find(node => node.type === 'catch' && !['transport-errors', 'errors'].includes(String(node.id)) && (node.scope as string[] | null)?.includes('dlt645-client'));
  assert.ok(presenceCatch, 'presence observes the state machine, not the raw socket');
  assert.equal(byId(meter().flows, 'transport').port, '4001');
});

test('DL/T 645 validates the serial server, meter address, preamble and identifiers before deployment', () => {
  assert.throws(() => meter({ host: '' }), /不能为空/);
  assert.throws(() => meter({ host: 'http://gw' }), /设备地址/);
  assert.throws(() => meter({ meterAddress: '' }), /不能为空|表地址/);
  assert.throws(() => meter({ meterAddress: '12345678901X' }), /表地址/);
  assert.throws(() => meter({ preamble: 5 }), /前导/);
  assert.throws(() => meter({ points: [point('00010000', 'a'), point('04000401', 'b')] }), /第 2 行.*DI\/XXX/);
  assert.match(String(byId(meter({ meterAddress: 'AAAAAAAAAAAA' }).flows, 'dlt645-client').func), /"wildcard":true/);
});

test('one DL/T 645 round decodes through the shared transform with presence prefixes', () => {
  const { flows } = meter({ points: [point('00010000', 'energy'), point('02010100', 'ua'), point('02030000', 'powerW', 1000)] });
  const client = byId(flows, 'dlt645-client'), decode = byId(flows, 'decode');
  const errors: string[] = [];
  const context = createContext({ Buffer, setTimeout: () => 1, clearTimeout: () => undefined, node: { error: (s: string) => errors.push(s), warn() {}, status() {} } });
  runInContext(`(function(){${String(client.initialize)}})()`, context);
  const run = (msg: Record<string, unknown>) => { context.msg = msg; return runInContext(`(function(msg){${String(client.func)}})(msg)`, context); };
  const reply = (di: string, data: number[]) => {
    const body = [0x68, 0x23, 0x01, 0x00, 0x12, 0x19, 0x20, 0x68, 0x91, 4 + data.length,
      ...[...Buffer.from(di, 'hex').reverse(), ...data].map(byte => (byte + 0x33) & 0xff)];
    return Buffer.from([...body, body.reduce((sum, byte) => sum + byte, 0) & 0xff, 0x16]);
  };
  run({ _tleDlt645Poll: true });
  run({ payload: reply('00010000', [0x78, 0x56, 0x34, 0x12]) });
  run({ payload: reply('02010100', [0x01, 0x22]) });
  const sample = run({ payload: reply('02030000', [0x45, 0x23, 0x81]) })[1];
  const decoded = runInContext(`(function(msg,node){${String(decode.func)}})(msg,node)`, createContext({ msg: { payload: JSON.parse(JSON.stringify(sample.payload)) }, Buffer, node: { error: (s: string) => errors.push(s) } }));
  assert.deepEqual(JSON.parse(JSON.stringify(decoded.payload)), { energy: 123456.78, ua: 220.1, powerW: -1234.5 });
  assert.deepEqual(errors, []);
  const observe = (message: string) => runInContext(`(function(msg){${observationScript('dlt645')}})(msg)`, createContext({ msg: { error: { message } } }));
  assert.deepEqual(JSON.parse(JSON.stringify(observe('DLT645_ERROR: 1 个数据项读取失败：x'))), { reachable: true });
  for (const code of ['DLT645_TIMEOUT', 'DLT645_RESPONSE', 'DLT645_CONNECT_FAILED']) assert.deepEqual(JSON.parse(JSON.stringify(observe(`${code}: x`))), { unavailable: 'candidate', consecutive: true });
  assert.deepEqual(JSON.parse(JSON.stringify(observe('x DLT645_TIMEOUT: y'))), {});
});

test('DL/T 645 is a core-node power protocol in the catalogue, with the preview template disabled and control off', () => {
  const protocol = getProtocol('dlt645')!;
  assert.equal(protocol.status, 'available'); assert.equal(protocol.category, 'power');
  assert.deepEqual(protocol.requirements, []); assert.deepEqual(protocol.builtinNodeTypes, ['tcp request']);
  assert.equal(dlt645Recipe.controlSupported, false);
  assert.equal(dlt645Recipe.category, 'power');
  assert.equal(getBuiltinTemplate(dlt645Recipe.id)?.flows.find(node => node.type === 'tab')?.disabled, true);
});

test('DL/T 645-1997 renders 01H read frames, validates 4-digit identifiers and keeps 2007 the default', () => {
  assert.equal(dlt645Recipe.parameters.find(field => field.key === 'version')?.default, '2007');
  const client = String(byId(meter({ version: '1997', meterAddress: 'AAAA12345678', points: [point('9010', 'energy'), point('B611', 'ua')], preamble: 0 }).flows, 'dlt645-client').func);
  assert.match(client, /"addressHex":"78563412aaaa","code":1,"diBytes":2,"v1997":true/);
  assert.match(client, /"frame":"6878563412aaaa68010243c34116"/);
  assert.match(String(byId(meter().flows, 'dlt645-client').func), /"code":17,"diBytes":4,"v1997":false/);
  assert.throws(() => meter({ version: '1997' }), /第 1 行.*4 位.*2007/, 'the 2007 default row is flagged after switching');
  assert.throws(() => meter({ version: '1997', points: [point('9010', 'energy')], meterAddress: 'AAAA1234567A' }), /表地址/);
  assert.throws(() => meter({ version: '1998', points: [point('9010', 'energy')] }), /规约版本/);
});
