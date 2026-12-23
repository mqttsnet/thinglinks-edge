import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectionFailureKind } from './collection-failure.ts';

test('driver texts are sorted by what to check on site, the most specific cause first', () => {
  for (const [message, kind] of [
    ['Modbus 本轮采集未完成：READ_FAILED（Timed out）', 'timeout'],
    ['Modbus 本轮采集未完成：READ_TIMEOUT', 'timeout'],
    ['Modbus 分组 2 本轮未上报：READ_FAILED（Modbus exception 2: Illegal data address (register not supported by device)）', 'modbus-address'],
    ['Modbus 本轮采集未完成：READ_FAILED（Modbus exception 4: Slave device failure (device reports internal error)）', 'device-error'],
    ['You sent an input to inactive client. Please use initial delay on start or send data more slowly.', 'disconnected'],
    ['Modbus 本轮采集未完成：INVALID_RESPONSE', 'response'],
    ['PLC_CONNECT_FAILED: connect ECONNREFUSED 192.0.2.10:5001', 'refused'],
    ['PLC_CONNECT_FAILED: 连接已断开', 'disconnected'],
    ['PLC_TIMEOUT: 读取块 D100×1 超时', 'timeout'],
    ['PLC_END_CODE: 读取块 D100×1 返回结束代码 0xC056', 'device-error'],
    ['BACNET_ERROR: 1 个属性读取失败：analogInput:1', 'device-error'],
    ['COAP_RESPONSE: 应答不完整', 'response'],
    ['[132] DB [1]: "Accessing the object not allowed"', 's7-access'],
    ['Connect failed: BadCertificateUntrusted', 'opcua-cert'],
    ['Connect failed: BadUserAccessDenied', 'auth'],
    ['BadNodeIdUnknown', 'address'],
    ['RequestTimedOutError: Request timed out', 'timeout'],
    ['NoSuchObject: 1.3.6.1.4.1.9', 'address'],
    ['getaddrinfo ENOTFOUND meter.example.com', 'dns'],
    ['connect EHOSTUNREACH 192.0.2.10:102', 'unreachable'],
    ['设备接口未返回成功状态 (HTTP 401)', 'auth'],
    ['设备接口未返回成功状态 (HTTP 404)', 'address'],
    ['设备接口未返回成功状态 (HTTP 500)', 'device-error'],
    ['TCP 分帧失败：长度超过上限', 'response'],
    ['采集数据解析失败：字段 data.power 不存在', 'decode'],
    ['something new', 'other'],
  ] as const) assert.equal(collectionFailureKind(message), kind, message);
});
