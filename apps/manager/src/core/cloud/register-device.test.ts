import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerDevice, RegisterDeviceError, type RegisterCloud } from './register-device.ts';
import type { SubDeviceInfo } from './topo.ts';

const input = { nodeId: 'meter-01', name: '一号电表', productIdentification: 'P1', model: 'modbus-tcp' };

/** 模拟平台：devices 是平台上已有的设备 */
function platform(devices: Record<string, { gatewayId: string; product: string }> = {}, over: { state?: string; ignoreProduct?: boolean; reject?: string } = {}) {
  const added: SubDeviceInfo[] = [];
  const cloud: RegisterCloud = {
    status: () => ({ state: over.state ?? 'online', deviceIdentification: 'gw' }),
    querySubDevices: async (ids) => ({ statusCode: 0, data: ids.map((deviceId) => {
      const found = devices[deviceId];
      return found ? { deviceId, statusCode: 0, deviceInfo: { gatewayId: found.gatewayId, nodeType: 2, productIdentification: found.product } } : { deviceId, statusCode: 1 };
    }) }),
    registerSubDevice: async (device) => {
      added.push(device);
      if (over.reject) return { statusDesc: over.reject };
      devices[device.nodeId] = { gatewayId: 'gw', product: over.ignoreProduct ? 'GATEWAY' : device.productIdentification! };
      return null;
    },
  };
  return { cloud, added };
}

test('平台上没有这台设备时登记，名称和产品一起带过去', async () => {
  const { cloud, added } = platform();
  assert.deepEqual(await registerDevice(cloud, input), { state: 'created', productIdentification: 'P1', productMatched: true });
  assert.deepEqual(added, [{ nodeId: 'meter-01', name: '一号电表', manufacturerId: 'ThingLinks-Edge', model: 'modbus-tcp', productIdentification: 'P1' }]);
});

test('已经登记在这台网关下时直接使用，不重复登记；产品不同会说明', async () => {
  const { cloud, added } = platform({ 'meter-01': { gatewayId: 'gw', product: 'P2' } });
  assert.deepEqual(await registerDevice(cloud, input), { state: 'exists', productIdentification: 'P2', productMatched: false });
  assert.equal(added.length, 0);
});

test('平台忽略产品标识、建在网关的产品下时能发现', async () => {
  const { cloud } = platform({}, { ignoreProduct: true });
  assert.deepEqual(await registerDevice(cloud, input), { state: 'created', productIdentification: 'GATEWAY', productMatched: false });
});

test('平台拒绝时给出能照做的说明', async () => {
  const cases: Array<[string, RegExp]> = [['nodeId is exist; ', /不在当前网关下/], ['nodeId is invalid; ', /格式/], ['productIdentification does not exist or has no published version', /没有发布/], ['save failed', /没有登记成功/]];
  for (const [reject, expected] of cases) await assert.rejects(registerDevice(platform({}, { reject }).cloud, input), expected);
});

test('没有连上平台、或者填了网关自己的标识时，不发起登记', async () => {
  const offline = platform({}, { state: 'connecting' });
  await assert.rejects(registerDevice(offline.cloud, input), (error: RegisterDeviceError) => error.statusCode === 503);
  const own = platform();
  await assert.rejects(registerDevice(own.cloud, { ...input, nodeId: 'gw' }), /网关自己/);
  assert.equal(offline.added.length + own.added.length, 0);
});

test('登记的应答丢了，以查询结果为准', async () => {
  const { cloud } = platform();
  const add = cloud.registerSubDevice;
  cloud.registerSubDevice = async (device, gateway) => { await add(device, gateway); throw new Error('请求超时'); };
  assert.equal((await registerDevice(cloud, input)).state, 'created');
  cloud.registerSubDevice = async () => { throw new Error('请求超时'); };
  await assert.rejects(registerDevice(cloud, { ...input, nodeId: 'meter-02' }), /超时/);
});
