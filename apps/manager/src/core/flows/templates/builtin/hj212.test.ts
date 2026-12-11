import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { hj212Recipe } from './hj212.ts';
import { builtinTemplateTrial, getBuiltinTemplate, renderBuiltinTemplate } from '../catalog.ts';
import { getProtocol } from '../../../protocols/catalog.ts';
import { hj212Frame } from '../hj212-address.ts';

const point = (source: string, property: string, dataType = 'number', scale = 1) => ({ source, property, dataType, scale, offset: 0 });
type Flows = NonNullable<ReturnType<typeof renderBuiltinTemplate>>['flows'];
const byId = (flows: Flows, id: string) => flows.find(node => node.id === id)!;
const station = (values: Record<string, unknown> = {}) => renderBuiltinTemplate(hj212Recipe.id, {
  nodeId: 'station-01', serviceCode: 'telemetry', points: [point('a34004-Rtd', 'pm25')], ...values })!;

test('HJ 212 listens on a TCP port, answers on the same connection and reports through the shared transform', () => {
  const { flows, requirements } = station({ port: 9012, mn: '010000A8900016F000169DC0', silenceTimeout: 150 });
  const input = byId(flows, 'input'), server = byId(flows, 'hj212-server'), ack = byId(flows, 'ack');
  assert.deepEqual([input.type, input.server, input.port, input.datamode, input.datatype], ['tcp in', 'server', '9012', 'stream', 'buffer']);
  assert.deepEqual(input.wires, [['hj212-server']]);
  assert.deepEqual(server.wires, [['ack'], ['decode']]);
  assert.deepEqual([ack.type, ack.beserver, ack.wires], ['tcp out', 'reply', []]);
  assert.match(String(server.func), /"mn":"010000A8900016F000169DC0"/);
  assert.match(String(server.initialize), /__tleHj212=/); assert.match(String(server.finalize), /delete globalThis.__tleHj212/);
  assert.equal(byId(flows, 'device').address, ':9012');
  assert.deepEqual(requirements?.map(r => r.module), ['@mqttsnet/thinglinks-edge-nodes']);
  assert.deepEqual(getProtocol('hj212')?.builtinNodeTypes, ['tcp in', 'tcp out']);
  assert.ok(byId(flows, 'errors').scope && (byId(flows, 'errors').scope as string[]).includes('hj212-server'));
  const presence = flows.find(node => node.type === 'function' && String(node.func).includes('"silenceTimeoutMs":150000'));
  assert.ok(presence, 'presence goes offline after the configured silence');
  const trial = builtinTemplateTrial(hj212Recipe.id);
  assert.deepEqual(trial?.mode === 'listen' ? [trial.entry, trial.nodes] : [], ['input', ['input', 'hj212-server', 'ack']]);
});

test('HJ 212 validates MN and fields before deployment', () => {
  assert.throws(() => station({ mn: 'MN-01' }), /MN/);
  assert.throws(() => station({ port: 0 }), /端口/);
  assert.throws(() => station({ points: [point('a34004-Rtd', 'a'), point('a34004 Rtd', 'b')] }), /第 2 行.*数据字段/);
  assert.throws(() => station({ points: [point('20611:a34004-Avg', 'a')] }), /命令编码/);
});

test('one upload decodes through the shared transform', () => {
  const { flows } = station({ points: [point('a34004-Rtd', 'pm25'), point('a01001-Rtd', 'tempDeci', 'number', 10), point('a34004-Flag', 'flag', 'string'), point('SB1-RS', 'running', 'boolean')] });
  const server = byId(flows, 'hj212-server'), decode = byId(flows, 'decode');
  const context = createContext({ Buffer, Date, node: { error() {}, warn() {}, status() {} } });
  runInContext(`(function(){${String(server.initialize)}})()`, context);
  context.msg = { payload: Buffer.from(hj212Frame('QN=1;ST=22;CN=2011;PW=123456;MN=010000A8900016F000169DC0;Flag=4;CP=&&a34004-Rtd=35.2,a34004-Flag=N;a01001-Rtd=21.4;SB1-RS=0&&'), 'latin1'), _session: { id: 'x' } };
  const [, samples] = runInContext(`(function(msg){${String(server.func)}})(msg)`, context);
  const errors: string[] = [];
  const decoded = runInContext(`(function(msg,node){${String(decode.func)}})(msg,node)`, createContext({ msg: { payload: JSON.parse(JSON.stringify(samples[0].payload)) }, Buffer, node: { error: (s: string) => errors.push(s) } }));
  assert.deepEqual(JSON.parse(JSON.stringify(decoded.payload)), { pm25: 35.2, tempDeci: 214, flag: 'N', running: false });
  assert.equal(errors.length, 0, errors.join('\n'));
});

test('HJ 212 is a core-node environmental protocol in the catalogue, with the preview template disabled and control off', () => {
  const protocol = getProtocol('hj212')!;
  assert.equal(protocol.status, 'available'); assert.equal(protocol.category, 'environment');
  assert.deepEqual(protocol.requirements, []);
  assert.equal(hj212Recipe.controlSupported, false);
  assert.equal(getBuiltinTemplate(hj212Recipe.id)?.flows.find(node => node.type === 'tab')?.disabled, true);
  assert.equal(hj212Recipe.parameters.find(field => field.key === 'port')?.default, 9001);
});
