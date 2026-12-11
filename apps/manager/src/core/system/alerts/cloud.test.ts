import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AlertCloudAdapter } from './cloud.ts';
import type { AlertEvent } from './types.ts';
import type { CloudRuntime } from '../../cloud/runtime.ts';

test('uses actual gateway model, keeps identity pinned and publishes official datas envelope only', async () => {
  const requests: unknown[] = [], sent: unknown[] = [];
  let version = 'v', gatewayId = 'gw';
  const runtime = {
    connectionRevision: 1,
    status: () => ({ state: 'online', brokerUrl: 'mqtt://cloud', deviceIdentification: gatewayId, clientId: '1@1' }),
    fetchModel: async (request: unknown) => { requests.push(request); return { model: { productIdentification: 'p', services: [{ serviceCode: 'ops', serviceStatus: 0, properties: [{ propertyCode: 'event', datatype: 'string', maxlength: '2048' }] }] }, versionNo: version }; },
    publishGatewayData: async (payload: unknown) => { sent.push(payload); },
  } as unknown as CloudRuntime;
  const adapter = new AlertCloudAdapter(runtime);
  const mapping = { enabled: true, productIdentification: 'p', versionNo: 'v', serviceCode: 'ops', propertyCode: 'event' };
  const destination = await adapter.validate(mapping);
  assert.deepEqual(requests, [{}], 'must query own bound model, not an arbitrary product snapshot');
  const event: AlertEvent = { id: 'event-id', incidentId: 'incident', kind: 'test', source: 'system', phase: 'test', message: 'test', occurredAt: '2026-10-10T00:00:00Z', delivery: 'pending', attempts: 0, lastError: '', publishedAt: null };
  await adapter.publish(event, { mapping, destination });
  assert.deepEqual(sent, [{ devices: [{ deviceId: 'gw', services: [{ serviceCode: 'ops', data: { event: JSON.stringify({ id: 'event-id', incidentId: 'incident', kind: 'test', source: 'system', phase: 'test', message: 'test', occurredAt: event.occurredAt }) }, eventTime: Date.parse(event.occurredAt) }] }] }]);
  gatewayId = 'other';
  await assert.rejects(adapter.publish(event, { mapping, destination }), /目标网关/);
  gatewayId = 'gw'; version = 'new';
  await assert.rejects(adapter.validate(mapping), /绑定版本/);
  assert.equal(sent.length, 1);
});

test('model property must be unambiguous text with adequate declared capacity; offline is never published', async () => {
  let online = true;
  let property = { propertyCode: 'event', datatype: 'number', maxlength: '2048' };
  const runtime = { connectionRevision: 1, status: () => ({ state: online ? 'online' : 'offline', brokerUrl: 'mqtt://cloud', deviceIdentification: 'gw', clientId: '1@1' }), fetchModel: async () => ({ model: { productIdentification: 'p', services: [{ serviceCode: 'ops', properties: [property] }] }, versionNo: 'v' }) } as unknown as CloudRuntime;
  const adapter = new AlertCloudAdapter(runtime), mapping = { enabled: true, productIdentification: 'p', versionNo: 'v', serviceCode: 'ops', propertyCode: 'event' };
  await assert.rejects(adapter.validate(mapping), /文本/);
  property = { ...property, datatype: 'string', maxlength: '100' };
  await assert.rejects(adapter.validate(mapping), /1024/);
  online = false;
  await assert.rejects(adapter.validate(mapping), /未连接/);
});

test('model verification has a bounded deadline and does not publish on a partial/missing model', async () => {
  const runtime = { connectionRevision: 1, status: () => ({ state: 'online', brokerUrl: 'mqtt://cloud', deviceIdentification: 'gw', clientId: '1@1' }), fetchModel: async () => { await new Promise<void>(() => {}); } } as unknown as CloudRuntime;
  const adapter = new AlertCloudAdapter(runtime, { modelTimeoutMs: 5 });
  await assert.rejects(adapter.validate({ enabled: true, productIdentification: 'p', versionNo: 'v', serviceCode: 'ops', propertyCode: 'event' }), /超时/);
});
