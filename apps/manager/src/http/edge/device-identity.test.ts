import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { openDb } from '../../core/db.ts';
import { DeviceIdentities } from '../../core/edge/device-identity.ts';
import { registerIngest } from './ingest.ts';
import { registerField } from './field.ts';
import { registerDeviceIdentities } from './identities.ts';
import type { HttpContext } from '../context.ts';
import type { DataReportPayload } from '../../core/cloud/batch.ts';

async function fixture() {
  const db = openDb(':memory:');
  for (const id of ['line-a', 'line-b']) {
    db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES(?,?,'test',512,0.5,?,'test')").run(id, id, `/red/${id}/`);
  }
  const app = Fastify();
  const batches: DataReportPayload[] = [];
  const guards: unknown[] = [];
  const identities = new DeviceIdentities(db);
  const tokens = new Map([['token-a', 'line-a'], ['token-b', 'line-b']]);
  const ctx = {
    db, config: { basePath: '' }, deviceIdentities: identities,
    repo: { allIngestTokens: () => tokens, ingestToken: (id: string) => (id === 'line-a' ? 'token-a' : 'token-b') },
    guard: (_req: unknown, _reply: unknown, options: unknown) => { guards.push(options); return { username: 'admin' }; },
    visibleOnly: (_user: unknown, rows: unknown[]) => rows,
    cloudSink: async (payload: DataReportPayload) => { batches.push(payload); },
  } as unknown as HttpContext;
  registerIngest(app, ctx); registerField(app, ctx); registerDeviceIdentities(app, ctx);
  const uplink = (token: string, nodeId: string, value: number) => app.inject({ method: 'POST', url: '/api/edge/uplink',
    headers: { authorization: `Bearer ${token}` }, payload: { nodeId, serviceId: 'default', data: { temperature: value } } });
  const flush = async () => { await new Promise(resolve => setTimeout(resolve, 1_100)); };
  return { app, db, batches, guards, uplink, flush, close: async () => { await app.close(); db.close(); } };
}

test('另一个实例用已归属的编码上报：只记本地，不上云，回 409', async (t) => {
  const f = await fixture(); t.after(f.close);
  assert.equal((await f.uplink('token-a', 'pump-1', 21)).statusCode, 202);
  const rejected = await f.uplink('token-b', 'pump-1', 99);
  assert.equal(rejected.statusCode, 409, rejected.body);
  assert.equal(rejected.json().code, 'DEVICE_ID_NOT_GRANTED');
  assert.equal(rejected.json().cloud, 'conflict');
  assert.equal(rejected.json().accepted, 1, '本地照常记下');
  const localB = (await f.app.inject('/api/field/tags?instanceId=line-b&nodeId=pump-1')).json().tags;
  assert.equal(localB[0]?.lastValue, 99);
  // 网关自身的数据所有实例共用
  assert.equal((await f.uplink('token-b', '', 5)).statusCode, 202);
  await f.flush();
  const sent = f.batches.flatMap(batch => batch.devices.map(device => [device.deviceId, device.services[0]?.data]));
  assert.deepEqual(sent, [['pump-1', { temperature: 21 }], ['_gateway', { temperature: 5 }]], '实例 B 的 pump-1 没有发往云端');
  const metrics = (await f.app.inject('/api/edge/metrics')).json();
  assert.equal(metrics.batch.identityRejected, 1);
});

test('管理员授权、撤销都留审计；授权后第二个实例可以上云', async (t) => {
  const f = await fixture(); t.after(f.close);
  await f.uplink('token-a', 'pump-1', 21);
  await f.uplink('token-b', 'pump-1', 22);
  f.guards.length = 0;
  const listed = (await f.app.inject('/api/device-identities')).json();
  assert.deepEqual(listed.identities.map((item: { nodeId: string; instances: { instanceId: string }[] }) => [item.nodeId, item.instances.map(i => i.instanceId)]), [['pump-1', ['line-a']]]);
  assert.equal(listed.conflicts[0].instanceId, 'line-b');
  assert.equal((await f.app.inject({ method: 'PUT', url: '/api/device-identities/pump-1/instances/line-b' })).statusCode, 204);
  assert.equal((await f.uplink('token-b', 'pump-1', 23)).statusCode, 202);
  assert.equal((await f.app.inject({ method: 'DELETE', url: '/api/device-identities/pump-1/instances/line-b' })).statusCode, 204);
  assert.equal((await f.app.inject({ method: 'DELETE', url: '/api/device-identities/pump-1/instances/line-b' })).statusCode, 404);
  assert.equal((await f.app.inject({ method: 'PUT', url: '/api/device-identities/pump-1/instances/missing' })).statusCode, 404);
  assert.equal((await f.app.inject({ method: 'PUT', url: '/api/device-identities/_gateway/instances/line-b' })).statusCode, 400);
  const audit = f.db.prepare("SELECT action, target, instance_id, module FROM audit WHERE action LIKE 'device-identity-%' ORDER BY id").all();
  assert.deepEqual(audit, [
    { action: 'device-identity-grant', target: 'pump-1', instance_id: 'line-b', module: 'cloud' },
    { action: 'device-identity-revoke', target: 'pump-1', instance_id: 'line-b', module: 'cloud' },
  ]);
  assert.ok(f.guards.length >= 4 && f.guards.every(options => (options as { need: string }).need === 'system:manage'), '只有 system:manage 能看和改');
});
