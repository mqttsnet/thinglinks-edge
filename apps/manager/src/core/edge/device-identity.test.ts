import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate, openDb, type Db } from '../db.ts';
import { DeviceIdentities, DeviceIdentityError } from './device-identity.ts';

const addInstance = (db: Db, id: string) => db.prepare(
  'INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES(?,?,?,512,1,?,?)',
).run(id, id, 'test', `/red/${id}/`, 'fixture');

function fixture() {
  const db = openDb(':memory:');
  for (const id of ['line-a', 'line-b', 'line-c']) addInstance(db, id);
  return { db, ids: new DeviceIdentities(db) };
}

test('第一个上云的实例认领编码，别的实例被拒并留下冲突记录', () => {
  const { ids } = fixture();
  assert.equal(ids.use('line-a', 'pump-1', 'uplink'), true);
  assert.equal(ids.use('line-a', 'pump-1', 'presence'), true);
  assert.equal(ids.use('line-b', 'pump-1', 'uplink'), false);
  assert.equal(ids.use('line-b', 'pump-1', 'binding'), false);
  assert.deepEqual(ids.owners('pump-1'), ['line-a']);
  const [conflict] = ids.conflicts();
  assert.equal(conflict?.nodeId, 'pump-1');
  assert.equal(conflict?.instanceId, 'line-b');
  assert.deepEqual(conflict?.owners, ['line-a']);
  assert.equal(conflict?.count, 2);
  assert.equal(conflict?.use, 'binding');
});

test('_gateway 所有实例共用，不进归属表', () => {
  const { ids } = fixture();
  assert.equal(ids.use('line-a', '_gateway', 'uplink'), true);
  assert.equal(ids.use('line-b', '_gateway', 'uplink'), true);
  assert.deepEqual(ids.list(), []);
  assert.throws(() => ids.grant('_gateway', 'line-a', 'admin'), DeviceIdentityError);
});

test('管理员授权后第二个实例也能上云；撤销最后一个之后编码重新无主', () => {
  const { ids } = fixture();
  ids.use('line-a', 'pump-1', 'uplink');
  ids.use('line-b', 'pump-1', 'uplink');
  ids.grant('pump-1', 'line-b', 'admin');
  assert.equal(ids.use('line-b', 'pump-1', 'uplink'), true);
  assert.deepEqual(ids.conflicts(), [], '授权后对应的冲突记录清掉');
  assert.deepEqual(ids.list()[0]?.instances.map(item => [item.instanceId, item.source, item.grantedBy]),
    [['line-a', 'auto', ''], ['line-b', 'admin', 'admin']]);
  assert.equal(ids.revoke('pump-1', 'line-a'), true);
  assert.equal(ids.revoke('pump-1', 'line-b'), true);
  assert.equal(ids.use('line-c', 'pump-1', 'uplink'), true);
  assert.deepEqual(ids.owners('pump-1'), ['line-c']);
});

test('授权校验编码格式与实例是否存在', () => {
  const { ids } = fixture();
  assert.throws(() => ids.grant('bad/id', 'line-a', 'admin'), /格式无效/);
  assert.throws(() => ids.grant('pump-1', 'missing', 'admin'), (e: unknown) => e instanceof DeviceIdentityError && e.statusCode === 404);
});

test('删除实例时它的归属一起清掉', () => {
  const { db, ids } = fixture();
  ids.use('line-a', 'pump-1', 'uplink');
  db.prepare('DELETE FROM instance WHERE id = ?').run('line-a');
  assert.equal(ids.use('line-b', 'pump-1', 'uplink'), true);
});

test('不存在的实例不能认领；自动归属有总量上限', () => {
  const { db } = fixture();
  const ids = new DeviceIdentities(db, { maxIdentities: 2 });
  assert.equal(ids.use('ghost', 'pump-1', 'uplink'), false);
  assert.equal(ids.use('line-a', 'pump-1', 'uplink'), true);
  assert.equal(ids.use('line-a', 'pump-2', 'uplink'), true);
  assert.equal(ids.use('line-a', 'pump-3', 'uplink'), false, '到上限后不再自动认领');
  assert.equal(ids.use('line-a', 'pump-1', 'uplink'), true, '已有的不受影响');
});

test('冲突记录有条数上限', () => {
  const { ids } = fixture();
  for (let i = 0; i < 100; i += 1) { ids.use('line-a', `dev-${i}`, 'uplink'); ids.use('line-b', `dev-${i}`, 'uplink'); }
  assert.equal(ids.conflicts().length, 64);
});

test('升级时已在用的 (编码, 实例) 组合全部授权，现有的多实例采集不断', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, 28);
  for (const id of ['line-a', 'line-b']) addInstance(db, id);
  const device = db.prepare('INSERT INTO field_device(instance_id,node_id,name) VALUES(?,?,?)');
  device.run('line-a', 'shared-meter', 'm'); device.run('line-b', 'shared-meter', 'm');
  device.run('line-a', 'only-a', 'a'); device.run('line-a', '_gateway', 'g');
  db.prepare("INSERT INTO cloud_command_binding(instance_id,consumer_id,node_id,service_code,commands_json,last_seen) VALUES('line-b','c','valve-b','default','[]',0)").run();
  db.prepare("INSERT INTO cloud_presence(gateway_id,instance_id,device_id) VALUES('gw','line-b','pump-b')").run();
  db.prepare("INSERT INTO cloud_presence(gateway_id,instance_id,device_id) VALUES('gw','removed','orphan')").run();
  assert.equal(migrate(db), 30);
  const ids = new DeviceIdentities(db as unknown as Db);
  assert.deepEqual(ids.list().map(item => [item.nodeId, item.instances.map(grant => `${grant.instanceId}:${grant.source}`)]), [
    ['only-a', ['line-a:migration']],
    ['pump-b', ['line-b:migration']],
    ['shared-meter', ['line-a:migration', 'line-b:migration']],
    ['valve-b', ['line-b:migration']],
  ]);
  assert.equal(ids.use('line-b', 'shared-meter', 'uplink'), true);
  assert.equal(ids.use('line-a', 'valve-b', 'binding'), false);
});
