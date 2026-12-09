import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { enipRecipe } from './enip.ts';
import { builtinTemplateTrial, getBuiltinTemplate, renderBuiltinTemplate } from '../catalog.ts';
import { getProtocol } from '../../../protocols/catalog.ts';
import { observationScript } from '../presence-observation.ts';

const point = (source: string, property: string, dataType = 'number', scale = 1) => ({ source, property, dataType, scale, offset: 0 });
type Flows = NonNullable<ReturnType<typeof renderBuiltinTemplate>>['flows'];
const byId = (flows: Flows, id: string) => flows.find(node => node.id === id)!;
const logix = (values: Record<string, unknown> = {}) => renderBuiltinTemplate(enipRecipe.id, {
  nodeId: 'line-plc', serviceCode: 'telemetry', host: '192.0.2.110', points: [point('Tank.Level', 'level')], ...values })!;

test('EtherNet/IP renders a core TCP connection driven by the tag read state machine', () => {
  const { flows, requirements } = logix({ interval: 10, timeoutMs: 1500, slot: 2 });
  const transport = byId(flows, 'transport'), client = byId(flows, 'enip-client');
  assert.deepEqual([transport.type, transport.server, transport.port, transport.out, transport.ret], ['tcp request', '192.0.2.110', '44818', 'sit', 'buffer']);
  assert.deepEqual(transport.wires, [['enip-client']]);
  assert.deepEqual(client.wires, [['transport'], ['decode']]);
  assert.match(String(client.initialize), /__tleEnipPoll=/); assert.match(String(client.finalize), /delete globalThis.__tleEnipPoll/);
  assert.match(String(client.func), /"timeoutMs":1500/);
  assert.match(String(client.func), /5202200624010a02.{4}0a02200224010100.*01000102"/, 'routes to slot 2');
  assert.deepEqual(byId(flows, 'enip-poll').props, [{ p: '_tleEnipPoll', v: 'true', vt: 'bool' }]);
  assert.equal(byId(flows, 'enip-poll').repeat, '10');
  assert.deepEqual([byId(flows, 'transport-errors').scope, byId(flows, 'transport-status').scope], [['transport'], ['transport']]);
  assert.equal(byId(flows, 'device').address, '192.0.2.110:44818');
  assert.deepEqual(requirements?.map(r => r.module), ['@mqttsnet/thinglinks-edge-nodes']);
  assert.deepEqual(getProtocol('enip')?.builtinNodeTypes, ['tcp request']);
  const presenceCatch = flows.find(node => node.type === 'catch' && !['transport-errors', 'errors'].includes(String(node.id)) && (node.scope as string[] | null)?.includes('enip-client'));
  assert.ok(presenceCatch, 'presence observes the state machine, not the raw socket');

  const micro = byId(logix({ controller: 'micro800', slot: 5 }).flows, 'enip-client');
  assert.doesNotMatch(String(micro.func), /52022006/, 'Micro800 is not routed');
  const trial = builtinTemplateTrial(enipRecipe.id);
  assert.deepEqual(trial?.mode === 'round' ? [trial.client, trial.poll] : [], ['enip-client', '_tleEnipPoll']);
});

test('EtherNet/IP validates the controller, slot and tag names before deployment', () => {
  assert.throws(() => logix({ host: '' }), /不能为空/);
  assert.throws(() => logix({ controller: 'slc500' }), /控制器类型/);
  assert.throws(() => logix({ slot: 17 }), /槽号/);
  assert.throws(() => logix({ timeoutMs: 50 }), /超时/);
  assert.throws(() => logix({ points: [point('Ok', 'a'), point('Bad-Tag', 'b')] }), /第 2 行.*标签名/);
  assert.throws(() => logix({ points: [point('Status.3', 'b', 'string')] }), /数值或布尔/);
});

test('one EtherNet/IP round decodes through the shared transform and classifies presence', () => {
  const { flows } = logix({ points: [point('Tank.Level', 'level', 'number', 0.1), point('Status.0', 'running', 'boolean'), point('Batch', 'batch', 'string')] });
  const client = byId(flows, 'enip-client'), decode = byId(flows, 'decode');
  const errors: string[] = [];
  const context = createContext({ Buffer, setTimeout: () => 1, clearTimeout: () => undefined, node: { error: (s: string) => errors.push(s), warn() {}, status() {} } });
  runInContext(`(function(){${String(client.initialize)}})()`, context);
  const run = (msg: Record<string, unknown>) => { context.msg = msg; return runInContext(`(function(msg){${String(client.func)}})(msg)`, context); };
  const reply = (command: number, seq: number, data: Buffer) => {
    const head = Buffer.alloc(24);
    head.writeUInt16LE(command, 0); head.writeUInt16LE(data.length, 2); head.writeUInt32LE(0x11, 4); head.writeUInt32LE(seq, 12);
    return Buffer.concat([head, data]);
  };
  const register = run({ _tleEnipPoll: true })[0].payload as Buffer;
  const read = run({ payload: reply(0x65, register.readUInt32LE(12), Buffer.from('01000000', 'hex')) })[0].payload as Buffer;
  const text = Buffer.alloc(88); text.writeInt32LE(4); text.write('B-07', 4, 'latin1');
  const replies = [Buffer.from('cc000000c40042000000', 'hex'), Buffer.from('cc000000c3000100', 'hex'), Buffer.concat([Buffer.from('cc000000a002ce0f', 'hex'), text])];
  const head = Buffer.alloc(8); head.writeUInt16LE(3, 0);
  let offset = 8; replies.forEach((r, i) => { head.writeUInt16LE(offset, 2 + i * 2); offset += r.length; });
  const cip = Buffer.concat([Buffer.from('8a000000', 'hex'), head.subarray(0, 8), ...replies]);
  const cpf = Buffer.from('00000000' + '0000' + '0200' + '00000000' + 'b2000000', 'hex'); cpf.writeUInt16LE(cip.length, 14);
  const sample = run({ payload: reply(0x6f, read.readUInt32LE(12), Buffer.concat([cpf, cip])) })[1];
  assert.equal(errors.length, 0, errors.join('\n'));
  const decoded = runInContext(`(function(msg,node){${String(decode.func)}})(msg,node)`, createContext({ msg: { payload: JSON.parse(JSON.stringify(sample.payload)) }, Buffer, node: { error: (s: string) => errors.push(s) } }));
  assert.deepEqual(JSON.parse(JSON.stringify(decoded.payload)), { level: 6.6, running: true, batch: 'B-07' });
  assert.deepEqual(errors, []);

  const classify = (detail: string) => runInContext(`(function(msg){${observationScript('enip')}})(msg)`, createContext({ msg: { error: { message: detail } } }));
  assert.deepEqual(JSON.parse(JSON.stringify(classify('ENIP_ERROR: 1 个标签读取失败：Missing 标签不存在'))), { reachable: true });
  for (const code of ['ENIP_TIMEOUT', 'ENIP_RESPONSE', 'ENIP_CONNECT_FAILED']) {
    assert.deepEqual(JSON.parse(JSON.stringify(classify(`${code}: x`))), { unavailable: 'candidate', consecutive: true }, code);
  }
});

test('EtherNet/IP is a core-node industrial protocol in the catalogue, with the preview template disabled and control off', () => {
  const protocol = getProtocol('enip')!;
  assert.equal(protocol.status, 'available'); assert.equal(protocol.category, 'industrial');
  assert.deepEqual(protocol.requirements, []);
  assert.equal(enipRecipe.controlSupported, false);
  assert.equal(getBuiltinTemplate(enipRecipe.id)?.flows.find(node => node.type === 'tab')?.disabled, true);
  assert.equal(enipRecipe.parameters.find(field => field.key === 'port')?.default, 44818);
});
