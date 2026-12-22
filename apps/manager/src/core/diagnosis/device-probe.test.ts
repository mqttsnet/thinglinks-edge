import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceEndpoint, isPushDevice, probeOutcome } from './device-probe.ts';

test('only addresses that are certainly TCP are probed', () => {
  const at = (host: string, port: number) => ({ host, port });
  assert.deepEqual(deviceEndpoint('modbus-tcp', '192.0.2.10:502'), at('192.0.2.10', 502));
  assert.deepEqual(deviceEndpoint('S7', '192.0.2.11:102'), at('192.0.2.11', 102));
  assert.deepEqual(deviceEndpoint('opcua', 'opc.tcp://192.0.2.12:4840/plc'), at('192.0.2.12', 4840));
  assert.deepEqual(deviceEndpoint('http', 'https://meter.example.com/api?x=1'), at('meter.example.com', 443));
  assert.deepEqual(deviceEndpoint('mqtt', 'mqtt://192.0.2.13:1883/site/meter'), at('192.0.2.13', 1883));
  // UDP 协议、监听地址、推送路径、认不出的协议或写法都不测
  for (const [protocol, address] of [
    ['snmp', '192.0.2.10:161'], ['bacnet', '192.0.2.10:47808'], ['fins', '192.0.2.10:9600'], ['coap', 'coap://192.0.2.10:5683'],
    ['udp', ':9001'], ['tcp', ':9002'], ['hj212', ':9003'], ['http', '/meters/push'], ['my-bus', '192.0.2.10:7000'],
    ['modbus-tcp', ''], ['modbus-tcp', '192.0.2.10'], ['modbus-tcp', '192.0.2.10:99999'], ['modbus-rtu', '/dev/ttyUSB0'],
  ] as const) assert.equal(deviceEndpoint(protocol, address), null, `${protocol} ${address}`);
});

test('loopback means the instance itself, and proxied HTTP cannot be judged by a direct connection', () => {
  for (const host of ['127.0.0.1', 'localhost', '[::1]', '0.0.0.0']) assert.equal(deviceEndpoint('modbus-tcp', `${host}:502`), null, host);
  assert.equal(deviceEndpoint('http', 'http://192.0.2.10/api', true), null);
  assert.notEqual(deviceEndpoint('modbus-tcp', '192.0.2.10:502', true), null);
});

test('devices that report on their own are told apart from devices the gateway reads', () => {
  for (const [protocol, address] of [['tcp', ':9002'], ['udp', ':9001'], ['hj212', ':9003'], ['http', '/push'], ['mqtt', 'mqtt://192.0.2.13:1883/t']] as const) {
    assert.equal(isPushDevice(protocol, address), true, protocol);
  }
  for (const [protocol, address] of [['modbus-tcp', '192.0.2.10:502'], ['http', 'http://192.0.2.10/api'], ['snmp', '192.0.2.10:161'], ['', '']] as const) {
    assert.equal(isPushDevice(protocol, address), false, protocol);
  }
});

test('an error that says nothing about the device is not a verdict', () => {
  assert.equal(probeOutcome(null), 'reachable');
  assert.equal(probeOutcome('ECONNREFUSED'), 'refused');
  assert.equal(probeOutcome('ETIMEDOUT'), 'unreachable');
  assert.equal(probeOutcome('EHOSTUNREACH'), 'unreachable');
  assert.equal(probeOutcome('ENOTFOUND'), 'dns');
  assert.equal(probeOutcome('EMFILE'), null);
});
