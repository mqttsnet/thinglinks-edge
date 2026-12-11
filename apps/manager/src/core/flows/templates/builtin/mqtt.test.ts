import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { mqttRecipe, subscriptionTopic, mqttClientId } from './mqtt.ts';
import { getBuiltinTemplate, renderBuiltinTemplate } from '../catalog.ts';
import { getProtocol } from '../../../protocols/catalog.ts';
import { appendFlows } from '../../merge.ts';

const base = { nodeId: 'meter-01', serviceCode: 'telemetry', host: '192.0.2.20', topic: 'factory/line1/meter01' };
const render = (values: Record<string, unknown> = {}) => renderBuiltinTemplate(mqttRecipe.id, { ...base, ...values })!;
const node = (flows: ReturnType<typeof render>['flows'], id: string) => flows.find(item => item.id === id)!;

test('MQTT access subscribes through one tab-private broker connection with no credentials in the flow', () => {
  const { flows } = render({ port: 1884, qos: '0', clientId: 'edge-line1' });
  const broker = flows.find(item => item.type === 'mqtt-broker')!, input = flows.find(item => item.type === 'mqtt in')!;
  assert.equal(broker.z, 'tab');
  assert.equal(broker.broker, '192.0.2.20'); assert.equal(broker.port, '1884'); assert.equal(broker.usetls, false);
  assert.equal(broker.protocolVersion, 4); assert.equal(broker.cleansession, true); assert.equal(broker.clientid, 'edge-line1');
  assert.equal(broker.willTopic, ''); assert.equal(broker.birthTopic, '');
  assert.equal(input.broker, broker.id); assert.equal(input.topic, 'factory/line1/meter01');
  assert.equal(input.qos, '0'); assert.equal(input.datatype, 'buffer'); assert.equal(input.rap, false);
  assert.doesNotMatch(JSON.stringify(flows), /"(credentials|user|password)"/);
  assert.equal(flows.some(item => ['mqtt out', 'exec'].includes(item.type)), false);
  assert.equal(node(flows, 'device').protocol, 'mqtt');
  assert.equal(node(flows, 'device').address, 'mqtt://192.0.2.20:1884/factory/line1/meter01');
  assert.equal(render().flows.find(item => item.type === 'mqtt-broker')?.clientid, '');
});

test('retained messages replayed on subscribe are dropped by default and only kept when explicitly allowed', () => {
  const flows = render().flows;
  assert.deepEqual(flows.find(item => item.type === 'mqtt in')?.wires, [['fresh']]);
  const fresh = node(flows, 'fresh');
  const run = (msg: Record<string, unknown>) => runInNewContext(`(function(msg){${String(fresh.func)}})(msg)`, { msg });
  assert.equal(run({ retain: true, payload: '{}' }), null);
  assert.deepEqual(run({ retain: false, payload: '{}' }), { retain: false, payload: '{}' });
  const kept = render({ acceptRetained: true }).flows;
  assert.deepEqual(kept.find(item => item.type === 'mqtt in')?.wires, [['decode']]);
  assert.equal(kept.some(item => item.id === 'fresh'), false);
});

test('subscription topics follow MQTT filter rules and refuse system or shared subscriptions', () => {
  for (const topic of ['a/b', 'a/+/c', '#', 'factory/line1/#', '+/+', 'a b/c']) assert.equal(subscriptionTopic(topic), topic);
  for (const topic of ['', 'a/#/b', 'a/b#', 'a+/b', '$SYS/#', '$share/g/a', 'a/\u0000', 'x'.repeat(257)]) {
    assert.throws(() => subscriptionTopic(topic), /主题/);
  }
  assert.throws(() => render({ topic: 'a/#/b' }), /主题/);
  assert.throws(() => render({ topic: '' }));
});

test('client ID is optional, bounded and free of characters brokers reject', () => {
  assert.equal(mqttClientId(''), '');
  assert.equal(mqttClientId('edge_line-1.a:b'), 'edge_line-1.a:b');
  for (const value of ['has space', 'x'.repeat(65), 'a/b', '中文']) assert.throws(() => mqttClientId(value), /客户端 ID/);
});

test('JSON samples decode into mapped properties and silence timeout governs offline', () => {
  const flows = render({ silenceTimeout: 30, points: [{ source: 'm.t', property: 'temperature', dataType: 'number', scale: 0.1, offset: 0 }] }).flows;
  const decode = node(flows, 'decode'), errors: string[] = [];
  const out = runInNewContext(`(function(msg,node){${String(decode.func)}})(msg,node)`, {
    msg: { payload: Buffer.from('{"m":{"t":235}}') }, Buffer, node: { error: (s: string) => errors.push(s) },
  });
  assert.deepEqual(errors, []);
  assert.equal(out.payload.temperature, 23.5);
  assert.match(String(node(flows, 'presence').func), /"silenceTimeoutMs":30000/);
  assert.match(String(node(flows, 'presence').func), /"protocol":"push"/);
});

test('MQTT is an available base protocol, appends safely next to existing flows and is listed in the catalogue', () => {
  const protocol = getProtocol('mqtt')!;
  assert.equal(protocol.status, 'available');
  assert.deepEqual(protocol.builtinNodeTypes, ['mqtt in', 'mqtt-broker']);
  assert.equal(getBuiltinTemplate(mqttRecipe.id)?.flows.find(item => item.type === 'tab')?.disabled, true);
  const existing = [{ id: 'tab', type: 'tab', label: 'Existing' }, { id: 'broker', type: 'mqtt-broker' }];
  const merged = appendFlows(existing, render().flows);
  const broker = merged.find(item => item.type === 'mqtt-broker' && item.broker === '192.0.2.20')!;
  assert.notEqual(broker.id, 'broker');
  assert.equal(merged.find(item => item.type === 'mqtt in')?.broker, broker.id);
  assert.equal(mqttRecipe.controlSupported, false);
});
