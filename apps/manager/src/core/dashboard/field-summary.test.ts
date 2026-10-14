import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.ts';
import { FieldRegistry } from '../edge/registry.ts';
import { PresenceObservers } from '../edge/presence-observers/index.ts';
import { readFieldSummary } from './field-summary.ts';

test('聚合按实例授权和服务区分 300 点，不读取点位 JSON；未上报与零值不同', (t) => {
  const db = openDb(':memory:'); t.after(() => db.close());
  for (const id of ['a', 'b']) db.prepare('INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES(?,?,?,512,1,?,?)').run(id, id, 'test', `/red/${id}/`, 'fixture');
  const registry = new FieldRegistry(db);
  registry.upsertDevice('a', { nodeId: 'plc', name: 'PLC' });
  registry.upsertDevice('b', { nodeId: 'private-plc', name: 'Private PLC' });
  const at = '2026-10-10T10:00:00.000Z';
  for (let i = 0; i < 300; i++) {
    const serviceCode = i < 150 ? 'boiler' : 'cooling';
    const tagId = `point-${i % 150}`;
    registry.upsertTag('a', { nodeId: 'plc', serviceCode, tagId });
    if (i < 299) registry.recordValues('a', [{ nodeId: 'plc', serviceCode, tagId, value: i === 0 ? 0 : i, quality: i === 1 ? 'bad' : 'good', at }]);
  }
  registry.recordValues('b', [{ nodeId: 'private-plc', tagId: 'private', value: 42 }]);
  // Corrupt bulky values must not be parsed by a count-only endpoint.
  db.prepare("UPDATE field_tag SET last_value='not-json'").run();
  const running = new Map([['a', 'running'], ['b', 'running']] as const);
  assert.deepEqual(readFieldSummary(db, new Set(['a']), running), {
    devices: { total: 1, online: 1, offline: 0, unknown: 0 },
    tags: { total: 300, good: 298, bad: 1, unknown: 1 }, lastReportedAt: at,
  });
  assert.equal(readFieldSummary(db, 'all').tags.total, 301);
  assert.deepEqual(readFieldSummary(db, new Set()), { devices: { total: 0, online: 0, offline: 0, unknown: 0 }, tags: { total: 0, good: 0, bad: 0, unknown: 0 }, lastReportedAt: null });
});

test('设备观察器聚合优先于旧 online，未知/阻塞状态不得报告离线', (t) => {
  const db = openDb(':memory:'); t.after(() => db.close());
  db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES('a','a','test',512,1,'/red/a/','fixture')").run();
  const registry = new FieldRegistry(db), observers = new PresenceObservers(db);
  for (const nodeId of ['mixed', 'offline', 'unknown', 'new']) {
    registry.upsertDevice('a', { nodeId, name: nodeId });
    if (nodeId !== 'new') registry.setDeviceOnline('a', nodeId, true);
  }
  const set = (nodeId: string, observerId: string, online?: boolean) => {
    const scope = { instanceId: 'a', nodeId, observerId };
    const runNonce = `run-${nodeId}-${observerId}`;
    const ticket = observers.challenge(scope, runNonce).ticket;
    const run = observers.activate(scope, { runNonce, ticket });
    if (online !== undefined) observers.accept(scope, { runNonce, generation: run.generation, sequence: 1, ...(online ? { kind: 'sample' as const } : { kind: 'status' as const, online: false as const }) });
  };
  set('mixed', 'one', true); set('mixed', 'two', false); set('offline', 'one', false); set('unknown', 'one');
  const running = new Map([['a', 'running']] as const);
  assert.deepEqual(readFieldSummary(db, 'all', running).devices, { total: 4, online: 1, offline: 1, unknown: 2 });
  db.prepare("UPDATE presence_observer_device SET blocked_unknown=1 WHERE node_id='offline'").run();
  assert.deepEqual(readFieldSummary(db, 'all', running).devices, { total: 4, online: 1, offline: 0, unknown: 3 });
});
