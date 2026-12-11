import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.ts';
import { MetricsHistory } from '../health/metrics-history.ts';
import type { HostStats } from '../health/host-stats.ts';
import type { InstanceView } from '../instance/service.ts';
import { FieldRegistry } from '../edge/registry.ts';
import { DashboardService, type DashboardDependencies } from './service.ts';

const access = { instances: true, field: true, host: true, cloud: true, alerts: true };
const host: HostStats = { cpuCount: 4, loadPercent: 0, memTotalMb: 100, memUsedMb: 10, memPercent: 10, memReliable: true, diskTotalGb: null, diskUsedGb: null, diskPercent: null, uptimeSec: 300 };
const instance = (id: string, state = 'running'): InstanceView => ({ id, name: id, imageTag: 'fixture', memLimit: 512, cpuLimit: 1, adminRoot: `/red/${id}`, ports: [], state, running: state === 'running' });

test('部分失败不归零、不泄露原始错误，真实零值与未知磁盘保留', async (t) => {
  const db = openDb(':memory:'); t.after(() => db.close());
  const service = new DashboardService({ db, listInstances: async () => { throw new Error('secret@host/path'); }, readHost: async () => host });
  const result = await service.get('all', access);
  assert.equal(result.instances.state, 'unavailable'); assert.equal(result.instances.data, null);
  assert.equal(result.field.data?.devices.total, 0); assert.equal(result.host.data?.loadPercent, 0);
  assert.equal(result.host.data?.diskPercent, null); assert.equal(result.trend.data?.enabled, false);
  assert.equal(result.cloud.state, 'unavailable'); assert.ok(!JSON.stringify(result).includes('secret@host'));
});

test('已过期探针不冒充正常，停机不算异常；实例按授权裁剪并限制六条', async (t) => {
  const db = openDb(':memory:'); t.after(() => db.close());
  const metrics = new MetricsHistory(); let now = 100_000;
  metrics.record({ t: 60_000, host: { loadPercent: 0, memPercent: 20, diskPercent: null }, instances: { a: { cpuPercent: 0, memUsedMb: 3, memPercent: 1, latencyMs: 0, verdict: 'down' }, b: { cpuPercent: 0, memUsedMb: 3, memPercent: 1, latencyMs: 0, verdict: 'down' } } });
  const service = new DashboardService({ db, now: () => now, readHost: async () => host, metrics, listInstances: async () => [instance('a'), instance('b', 'exited'), ...Array.from({ length: 7 }, (_, i) => instance(`x${i}`))] });
  let result = await service.get(new Set(['a', 'b']), access);
  assert.equal(result.scope, 'assigned'); assert.equal(result.instances.data?.total, 2);
  assert.equal(result.instances.data?.healthStale, true); assert.equal(result.instances.data?.abnormal, 0);
  assert.equal(result.instances.data?.unknown, 1); assert.equal(result.instances.data?.stopped, 1);
  now = 70_000; result = await service.get('all', access);
  assert.equal(result.instances.data?.abnormal, 1); assert.equal(result.instances.data?.items[0]?.id, 'a');
  assert.equal(result.instances.data?.items.length, 6); assert.equal(result.instances.data?.hasMore, true);
  assert.equal(result.trend.data?.points[0]?.loadPercent, 0);
});

test('超时返回、底层挂起仍单飞，随后成功可恢复；禁用区块根本不触发读取', async (t) => {
  const db = openDb(':memory:'); t.after(() => db.close());
  let calls = 0, alertsRead = 0;
  let resolve!: (value: InstanceView[]) => void;
  const pending = new Promise<InstanceView[]>(done => { resolve = done; });
  const service = new DashboardService({ db, timeoutMs: 15, cacheMs: 0, readHost: async () => host,
    listInstances: async () => { calls++; return pending; },
    alerts: { config() { alertsRead++; throw new Error('not allowed'); }, events() { alertsRead++; throw new Error('not allowed'); } } as DashboardDependencies['alerts'],
  });
  const viewer = { ...access, alerts: false };
  const [first, second] = await Promise.all([service.get(new Set(['a']), viewer), service.get(new Set(['b']), viewer)]);
  assert.equal(first.instances.state, 'unavailable'); assert.equal(second.instances.state, 'unavailable');
  assert.equal((await service.get('all', viewer)).instances.state, 'unavailable'); assert.equal(calls, 1);
  assert.deepEqual(first.alerts, { state: 'forbidden', data: null, updatedAt: null, error: '' }); assert.equal(alertsRead, 0);
  resolve([instance('a')]); await new Promise(done => setImmediate(done));
  assert.equal((await service.get('all', viewer)).instances.data?.total, 1);
});

test('缓存读数共享五秒、按时刷新；云与缓存只投影公开字段且补传未知值不归零', async (t) => {
  const db = openDb(':memory:'); t.after(() => db.close());
  let now = 1_000_000, inventoryReads = 0, hostReads = 0, spoolReads = 0;
  const cloud = { status: () => ({ configured: true, state: 'online', connectedAt: '2026-10-10T00:00:00.000Z',
    published: 0, failed: 0, secure: true, lastErrorAt: null, brokerUrl: 'secret-broker',
    lastError: 'secret-runtime-error', deviceIdentification: 'secret-device', clientId: 'secret-client' }) } as DashboardDependencies['cloud'];
  const spool = { metrics: async () => { spoolReads++; return { pending: 0, bytes: 0, maxBytes: 1024, usagePercent: 0,
    full: false, policy: 'stop-accepting', writeHealth: 'unknown', replayed: 0, droppedOldest: 0,
    droppedNewest: 0, rejected: 0, lastFlushError: 'secret-fs-path', lastAppendError: '', lastReplayError: '', segments: 0 }; } } as DashboardDependencies['spool'];
  const service = new DashboardService({ db, now: () => now, cloud, spool,
    drainer: { progress: pending => ({ pending, running: false, ratePerSec: null, etaSec: null, reason: '没有待补传数据', reasonCode: 'nothing-pending' }) },
    listInstances: async () => { inventoryReads++; return []; }, readHost: async () => { hostReads++; return host; } });
  const first = await service.get('all', access); const second = await service.get('all', access);
  assert.equal(first.cloud.data?.published, 0); assert.equal(first.spool.data?.pending, 0);
  assert.equal(first.spool.data?.replay?.etaSec, null); assert.equal(first.spool.data?.writeHealth, 'unknown');
  assert.equal(first.spool.data?.replay?.reasonCode, 'nothing-pending');
  assert.equal(first.host.updatedAt, second.host.updatedAt); assert.ok(!JSON.stringify(first).includes('secret-'));
  assert.deepEqual([inventoryReads, hostReads, spoolReads], [1, 1, 1]);
  now += 5001;
  await service.get('all', access);
  assert.deepEqual([inventoryReads, hostReads, spoolReads], [2, 2, 2]);
});

test('资源与缓存读取挂起也有超时和单飞保护，现场台账与云状态仍可用', async (t) => {
  const db = openDb(':memory:'); t.after(() => db.close());
  let hostReads = 0, spoolReads = 0;
  const never = new Promise<never>(() => {});
  const service = new DashboardService({ db, timeoutMs: 10, cacheMs: 0, listInstances: async () => [],
    readHost: () => { hostReads++; return never; }, spool: { metrics: () => { spoolReads++; return never; } } });
  const first = await service.get('all', access), second = await service.get('all', access);
  assert.equal(first.host.state, 'unavailable'); assert.equal(second.spool.data, null);
  assert.equal(second.field.state, 'ok'); assert.equal(second.instances.state, 'ok');
  assert.deepEqual([hostReads, spoolReads], [1, 1]);
});

test('停机/暂停/缺失实例覆盖历史在线；Docker 失败保留总数和质量但在线归未知，授权仍隔离', async (t) => {
  const db = openDb(':memory:'); t.after(() => db.close());
  const registry = new FieldRegistry(db);
  const states = [['running', 'running'], ['stopped', 'exited'], ['paused', 'paused'], ['missing', 'missing']] as const;
  for (const [id] of states) {
    db.prepare('INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES(?,?,?,512,1,?,?)').run(id, id, 'test', `/red/${id}/`, 'fixture');
    registry.upsertDevice(id, { nodeId: 'plc', name: 'PLC' });
    registry.recordValues(id, [{ nodeId: 'plc', tagId: 'temperature', value: 0 }]);
  }
  let dockerFailed = false;
  const service = new DashboardService({ db, cacheMs: 0, readHost: async () => host,
    listInstances: async () => { if (dockerFailed) throw new Error('Docker unavailable'); return states.map(([id, state]) => instance(id, state)); } });
  const first = await service.get('all', access);
  assert.deepEqual(first.field.data?.devices, { total: 4, online: 1, offline: 3, unknown: 0 });
  const scoped = await service.get(new Set(['stopped']), access);
  assert.deepEqual(scoped.field.data?.devices, { total: 1, online: 0, offline: 1, unknown: 0 });
  assert.deepEqual(scoped.field.data?.tags, { total: 1, good: 1, bad: 0, unknown: 0 });
  dockerFailed = true;
  const failed = await service.get(new Set(['stopped']), access);
  assert.equal(failed.instances.state, 'unavailable'); assert.equal(failed.field.state, 'ok');
  assert.deepEqual(failed.field.data?.devices, { total: 1, online: 0, offline: 0, unknown: 1 });
  assert.equal(failed.field.data?.tags.good, 1);
  assert.equal(registry.devices('stopped')[0]?.online, true, 'dashboard must not mutate the observed state');
});
