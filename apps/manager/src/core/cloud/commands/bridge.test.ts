import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../db.ts';
import { CommandBridge } from './bridge.ts';
import type { DownlinkCommand } from '../gateway.ts';
import type { ProtocolMid } from '../mid.ts';
/**
 * 实例行与设备编码归属。命令声明要求编码归属于声明它的实例（core/edge/device-identity.ts）；
 * 这里把 device 同时授权给 a、b，保留对「多个活跃消费者」这条桥内防线的覆盖。
 */
function seedInstances(db: ReturnType<typeof openDb>) {
    for (const id of ['a', 'b'])
        db.prepare("INSERT OR IGNORE INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES(?,?,'test',512,0.5,?,'test')").run(id, id, `/red/${id}/`);
    for (const id of ['a', 'b'])
        db.prepare("INSERT OR IGNORE INTO device_identity(node_id,instance_id,source,granted_by) VALUES('device',?,'admin','fixture')").run(id);
}
function fixture(limits = {}) {
    const db = openDb(':memory:');
    seedInstances(db);
    let now = 1000;
    let online = true;
    const replies: {
        mid: ProtocolMid;
        body: any;
        gateway: string | undefined;
    }[] = [];
    const cloud = { status: () => ({ deviceIdentification: 'gateway' }), onCommand: () => () => { }, onStateChange: () => () => { },
        publishCommandResponse: async (mid: ProtocolMid, body: unknown, gateway?: string) => { if (!online)
            throw new Error('offline'); replies.push({ mid, body, gateway }); } };
    const bridge = new CommandBridge({ db, cloud, now: () => now, limits });
    const binding = { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control', commands: [{ cmd: 'set', param: 'value' }] };
    const command = (mid:ProtocolMid = 1, params: unknown = { value: 5 }): DownlinkCommand => ({ topic: '/v1/devices/gateway/command', gatewayId: 'gateway', mid, body: { deviceIdentification: 'device', productIdentification: 'product', msgType: 'cloudReq', serviceCode: 'control', cmd: 'set', params, versionNo: 'version' } });
    return { db, bridge, binding, command, replies, cloud, advance: (ms: number) => { now += ms; }, offline: () => { online = false; }, online: () => { online = true; } };
}
test('multi-service declaration routes identical commands and receipts within their own service', async () => {
    const f = fixture();
    try {
        const services = ['A', 'B'].map(serviceCode => ({ serviceCode, commands: [{ cmd: 'set', param: 'value' }] }));
        assert.deepEqual(f.bridge.registerBindings('a', { consumerId: 'consumer', nodeId: 'device', services }), { accepted: 2 });
        for (const [index, service] of services.entries()) {
            const command = f.command(index + 1, { value: index + 10 });
            await f.bridge.receive({ ...command, body: { ...command.body as object, serviceCode: service.serviceCode } });
        }
        for (const [index, service] of services.entries()) {
            const lease = f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: service.serviceCode });
            assert.equal(lease?.serviceCode, service.serviceCode);
            assert.deepEqual(lease?.params, { value: index + 10 });
            await f.bridge.complete('a', lease!.id, { leaseToken: lease!.leaseToken, ok: true });
            assert.equal(f.replies.at(-1)?.body.serviceCode, service.serviceCode);
        }
    } finally { await f.bridge.close(); f.db.close(); }
});
test('batch declaration retires only the same consumer scope and rolls back all changes on capacity failure', async () => {
    const f = fixture({ maxBindings: 4 });
    const service = (serviceCode: string) => ({ serviceCode, commands: [{ cmd: 'set', param: 'value' }] });
    const batch = (names: string[]) => ({ consumerId: 'consumer', nodeId: 'device', services: names.map(service) });
    const rows = () => f.db.prepare('SELECT instance_id,consumer_id,node_id,service_code,commands_json,last_seen FROM cloud_command_binding ORDER BY instance_id,consumer_id,node_id,service_code').all();
    try {
        f.bridge.registerBindings('a', batch(['A', 'B']));
        f.bridge.registerBindings('b', { ...f.binding, serviceCode: 'other' });
        f.bridge.registerBindings('a', { ...f.binding, consumerId: 'other', serviceCode: 'other' });
        const before = rows();
        f.advance(100);
        assert.throws(() => f.bridge.registerBindings('a', batch(['A', 'C', 'D'])), /上限/);
        assert.deepEqual(rows(), before, 'no partial replacement or heartbeat');
        f.bridge.registerBindings('a', batch(['B']));
        assert.deepEqual(rows().map((row: any) => row.service_code), ['B', 'other', 'other']);
        f.bridge.registerBindings('a', { ...f.binding, serviceCode: 'legacy' });
        assert.equal(rows().length, 4, 'legacy declaration never removes sibling services');
        assert.throws(() => f.bridge.registerBindings('a', batch(['B', 'B'])), /重复/);
        assert.throws(() => f.bridge.registerBindings('a', { ...batch(['B']), serviceCode: 'B' }), /未声明/);
        assert.throws(() => f.bridge.registerBindings('a', batch(Array.from({ length: 33 }, (_, i) => `s${i}`))), /32/);
        assert.throws(() => f.bridge.registerBindings('a', { ...batch(['B']), services: [service('A'), { serviceCode: 'B', commands: Array.from({ length: 64 }, (_, i) => ({ cmd: `c${i}`, param: 'value' })) }] }), /64/);
    } finally { await f.bridge.close(); f.db.close(); }
});
test('removed service or changed declaration permanently rejects queued commands before a later re-add', async () => {
    const f = fixture();
    const service = (serviceCode: string, param = 'value') => ({ serviceCode, commands: [{ cmd: 'set', param }] });
    const register = (services: ReturnType<typeof service>[]) => f.bridge.registerBindings('a', { consumerId: 'consumer', nodeId: 'device', services });
    try {
        register([service('A'), service('B')]);
        for (const [i, serviceCode] of ['A', 'B'].entries()) {
            const command = f.command(i + 1);
            await f.bridge.receive({ ...command, body: { ...command.body as object, serviceCode } });
        }
        register([service('A')]);
        assert.equal(f.bridge.list().find(record => record.serviceCode === 'B')?.status, 'rejected');
        assert.equal(f.bridge.list().find(record => record.serviceCode === 'A')?.status, 'queued');
        register([service('A'), service('B')]);
        assert.equal(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'B' }), null);
        register([service('A', 'target'), service('B')]);
        register([service('A'), service('B')]);
        assert.equal(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'A' }), null);
        await f.bridge.tick();
        assert.equal(f.replies.length, 2);
        assert.ok(f.replies.every(reply => reply.body.errCode === 1));
    } finally { await f.bridge.close(); f.db.close(); }
});
test('SQLite deduplicates adjacent Snowflake mids losslessly and returns their exact values through leases and receipts',async()=>{
  const f=fixture();const mids=['480000000000000001','480000000000000002','9223372036854775807'];
  try {
    f.bridge.registerBindings('a',f.binding);
    for(const mid of mids)await f.bridge.receive(f.command(mid));
    await f.bridge.receive(f.command(mids[0]!));assert.equal(f.bridge.list().length,3);
    const column=f.db.prepare('PRAGMA table_info(cloud_command)').all() as {name:string;type:string}[];
    assert.equal(column.find(c=>c.name==='mid')?.type,'TEXT');
    for(const mid of mids) {
      const lease=f.bridge.next('a',{consumerId:'consumer',nodeId:'device',serviceCode:'control'})!;
      assert.equal(lease.mid,mid);await f.bridge.complete('a',lease.id,{leaseToken:lease.leaseToken,ok:true});
      assert.equal(f.replies.at(-1)?.mid,mid);
    }
    await f.bridge.receive(f.command(mids[0]!));assert.equal(f.bridge.list().length,3);
    assert.equal(f.bridge.next('a',{consumerId:'consumer',nodeId:'device',serviceCode:'control'}),null);
  }finally{await f.bridge.close();f.db.close();}
});
test('retired MID high watermark compares decimal integers, never SQLite text lexicographic MAX',async()=>{
  const f=fixture({maxResults:1});
  try {
    f.bridge.registerBindings('a',f.binding);
    for(const mid of ['9999999999999999','10000000000000000','10000000000000001']) {
      await f.bridge.receive(f.command(mid));
      const lease=f.bridge.next('a',{consumerId:'consumer',nodeId:'device',serviceCode:'control'})!;
      await f.bridge.complete('a',lease.id,{leaseToken:lease.leaseToken,ok:true});
    }
    assert.equal((f.db.prepare('SELECT retired_mid FROM cloud_command_gateway').get() as {retired_mid:string}).retired_mid,'10000000000000000');
    await f.bridge.receive(f.command('10000000000000000'));
    assert.equal(f.bridge.next('a',{consumerId:'consumer',nodeId:'device',serviceCode:'control'}),null);
    assert.match(f.replies.at(-1)!.body.errMsg,/保留窗口/);
  }finally{await f.bridge.close();f.db.close();}
});
test('uncertain transport outcome stays unknown and never leases for execution again',async()=>{
  const f=fixture();try{
    f.bridge.registerBindings('a',f.binding);await f.bridge.receive(f.command());
    const poll={consumerId:f.binding.consumerId,nodeId:f.binding.nodeId,serviceCode:f.binding.serviceCode};
    const leased=f.bridge.next('a',poll)!;
    await f.bridge.complete('a',leased.id,{leaseToken:leased.leaseToken,ok:false,unknown:true,error:'设备应答超时，结果未知'});
    assert.equal(f.bridge.list()[0]!.status,'unknown');
    await f.bridge.receive(f.command());assert.equal(f.bridge.next('a',poll),null);
    assert.equal(f.replies.at(-1)!.body.errCode,1);
  }finally{f.db.close();}
});
test('declared commands lease once, require instance/token ownership, persist result and replay only receipt', async () => {
    const f = fixture();
    try {
        f.bridge.registerBindings('a', f.binding);
        await f.bridge.receive(f.command());
        const leased = f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' });
        assert.ok(leased);
        assert.deepEqual(leased.params, { value: 5 });
        assert.equal(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' }), null);
        await assert.rejects(() => f.bridge.complete('b', leased.id, { leaseToken: leased.leaseToken, ok: true }), /归属|实例/);
        await assert.rejects(() => f.bridge.complete('a', leased.id, { leaseToken: 'wrong', ok: true }), /令牌/);
        await f.bridge.complete('a', leased.id, { leaseToken: leased.leaseToken, ok: true, result: { value: 5 } });
    assert.equal(f.replies[0]?.mid, 1);
    assert.equal(String((f.replies[0]?.body as { commandIdentification?: string | number }).commandIdentification), '1');
        assert.equal(f.replies[0]?.body.errCode, 0);
        assert.equal(f.replies[0]?.body.msgType, 'deviceRsp');
        await f.bridge.receive(f.command());
        assert.equal(f.replies.length, 2);
        assert.equal(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' }), null);
        const restored = new CommandBridge({ db: f.db, cloud: f.cloud });
        assert.equal(restored.list()[0]?.status, 'succeeded');
    }
    finally {
        await f.bridge.close();
        f.db.close();
    }
});
test('undeclared parameters, unknown targets, conflicting bindings and unsafe mids never execute', async () => {
    const f = fixture();
    try {
        f.bridge.registerBindings('a', f.binding);
        f.bridge.registerBindings('b', f.binding);
        await f.bridge.receive(f.command(1, { value: 5, extra: 1 }));
        assert.equal(f.bridge.list()[0]?.status, 'rejected');
        await f.bridge.receive({ ...f.command(2), body: { ...(f.command(2).body as object), deviceIdentification: 'missing' } });
        await assert.rejects(() => f.bridge.receive(f.command(Number.MAX_SAFE_INTEGER + 1)), /mid/);
        await assert.rejects(() => f.bridge.receive(f.command(3, { value: 'x'.repeat(70000) })), /大小|上限/);
        assert.equal(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' }), null);
    }
    finally {
        await f.bridge.close();
        f.db.close();
    }
});
test('leased commands time out as unknown and never execute again; receipt retries do not redeliver', async () => {
    const f = fixture({ leaseMs: 1000 });
    try {
        f.bridge.registerBindings('a', f.binding);
        await f.bridge.receive(f.command());
        const lease = f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' });
        assert.ok(lease);
        f.offline();
        f.advance(1001);
        await f.bridge.tick();
        assert.equal(f.bridge.list()[0]?.status, 'unknown');
        assert.equal(f.replies.length, 0);
        assert.equal(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' }), null);
        await assert.rejects(() => f.bridge.complete('a', lease.id, { leaseToken: lease.leaseToken, ok: true }), /超时|未知/);
        f.online();
        await f.bridge.tick();
        assert.equal(f.replies[0]?.body.errCode, 1);
        assert.match(f.replies[0]?.body.errMsg, /未知/);
    }
    finally {
        await f.bridge.close();
        f.db.close();
    }
});
test('expired bindings and bounded pending/results do not execute evicted duplicate mids', async () => {
    const f = fixture({ bindingTtlMs: 1000, maxPending: 1, maxResults: 1 });
    try {
        f.bridge.registerBindings('a', f.binding);
        await f.bridge.receive(f.command(1));
        await f.bridge.receive(f.command(2));
        assert.equal(f.bridge.list().filter(c => c.status === 'queued').length, 1);
        const lease = f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' });
        assert.ok(lease);
        await f.bridge.complete('a', lease.id, { leaseToken: lease.leaseToken, ok: true });
        await f.bridge.receive(f.command(1));
        assert.equal(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' }), null);
        f.advance(1001);
        await f.bridge.receive(f.command(3));
        assert.equal(f.bridge.list().some(c => c.mid === 3 && c.status === 'queued'), false);
        assert.ok(f.bridge.list().filter(c => !['queued', 'leased'].includes(c.status)).length <= 1);
    }
    finally {
        await f.bridge.close();
        f.db.close();
    }
});
test('one device service executes serially, duplicate consumers cannot race, and old gateway queues stay isolated', async () => {
    const f = fixture();
    try {
        f.bridge.registerBindings('a', f.binding);
        await f.bridge.receive(f.command(1));
        await f.bridge.receive(f.command(2));
        const first = f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' });
        assert.ok(first);
        assert.equal(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' }), null);
        await f.bridge.complete('a', first.id, { leaseToken: first.leaseToken, ok: true });
        f.bridge.registerBindings('a', { ...f.binding, consumerId: 'duplicate' });
        assert.equal(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' }), null);
        assert.equal(f.bridge.list().find(row => row.mid === 2)?.status, 'rejected');
        await f.bridge.receive({ ...f.command(3), gatewayId: 'previous-gateway' });
        assert.equal(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' }), null);
    }
    finally {
        await f.bridge.close();
        f.db.close();
    }
});
test('late completion persists unknown even when no periodic tick has run', async () => {
    const f = fixture({ leaseMs: 1000 });
    try {
        f.bridge.registerBindings('a', f.binding);
        await f.bridge.receive(f.command());
        const lease = f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' });
        assert.ok(lease);
        f.advance(1001);
        await assert.rejects(() => f.bridge.complete('a', lease.id, { leaseToken: lease.leaseToken, ok: true }), /未知/);
        assert.equal(f.bridge.list()[0]?.status, 'unknown');
    }
    finally {
        await f.bridge.close();
        f.db.close();
    }
});
test('pending commands from another cloud identity are never leased after reconfiguration', async () => {
    const f = fixture();
    try {
        f.bridge.registerBindings('a', f.binding);
        await f.bridge.receive({ ...f.command(4), gatewayId: 'previous-gateway', topic: '/v1/devices/previous-gateway/command' });
        assert.equal(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' }), null);
        assert.equal(f.bridge.list()[0]?.status, 'queued');
    }
    finally {
        await f.bridge.close();
        f.db.close();
    }
});
test('close waits for a pending receipt before the owner closes the database', async () => {
    const f = fixture();
    let release!: () => void;
    f.cloud.publishCommandResponse = async () => new Promise<void>(resolve => { release = resolve; });
    const receiving = f.bridge.receive(f.command());
    let closed = false;
    const closing = Promise.resolve(f.bridge.close()).then(() => { closed = true; });
    await Promise.resolve();
    assert.equal(closed, false);
    release();
    await receiving;
    await closing;
    f.db.close();
});

test('execution checks the explicitly addressed cached model, including models loaded after queueing', async () => {
    const f = fixture();
    let cached: import('../model-client.ts').ProductModel | undefined;
    const queries: string[][] = [];
    Object.assign(f.cloud, { getCachedModel: (product: string, version: string) => { queries.push([product, version]); return cached; } });
    try {
        f.bridge.registerBindings('a', f.binding);
        await f.bridge.receive(f.command(1));
        assert.equal(f.bridge.list()[0]?.modelChecked, false);
        cached = { services: [{ serviceCode: 'control', commands: [{ commandCode: 'set', requests: [{ parameterCode: 'value', datatype: 'int', min: '0', max: '1' }] }] }] };
        assert.equal(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' }), null);
        assert.equal(f.bridge.list()[0]?.status, 'rejected');
        assert.equal(f.bridge.list()[0]?.modelChecked, true);
        await f.bridge.receive(f.command(2));
        assert.equal(f.bridge.list().find(row => row.mid === 2)?.status, 'rejected');
        assert.deepEqual(queries[0], ['product', 'version']);
    } finally { await f.bridge.close(); f.db.close(); }
});

test('the lease response exposes the exact persisted absolute deadline from a single clock calculation', async () => {
    const db = openDb(':memory:');
    seedInstances(db);
    let now = 1000;
    const cloud = { status: () => ({ deviceIdentification: 'gateway' }), onCommand: () => () => {}, onStateChange: () => () => {}, publishCommandResponse: async () => {} };
    const bridge = new CommandBridge({ db, cloud, now: () => now++, limits: { leaseMs: 1000 } });
    try {
        bridge.registerBindings('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control', commands: [{ cmd: 'set', param: 'value' }] });
        await bridge.receive({ topic: '/v1/devices/gateway/command', gatewayId: 'gateway', mid: 1234, body: { deviceIdentification: 'device', msgType: 'cloudReq', serviceCode: 'control', cmd: 'set', params: { value: 5 } } });
        const leased = bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' })!;
        const row = db.prepare('SELECT lease_deadline FROM cloud_command WHERE id=?').get(leased.id) as { lease_deadline: number };
        assert.equal(leased.leaseDeadline, row.lease_deadline);
        assert.equal(Number.isSafeInteger(leased.leaseDeadline), true);
        now = leased.leaseDeadline;
        await bridge.tick();
        assert.equal(bridge.list()[0]?.status, 'unknown');
        assert.equal(bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' }), null);
    } finally { await bridge.close(); db.close(); }
});

test('a device code owned by another instance cannot be declared, so its commands never reach that instance', () => {
    const db = openDb(':memory:');
    seedInstances(db);
    db.prepare("DELETE FROM device_identity WHERE instance_id='b'").run();
    const cloud = { status: () => ({ deviceIdentification: 'gateway' }), onCommand: () => () => {}, onStateChange: () => () => {}, publishCommandResponse: async () => {} };
    const bridge = new CommandBridge({ db, cloud });
    try {
        const binding = { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control', commands: [{ cmd: 'set', param: 'value' }] };
        assert.throws(() => bridge.registerBindings('b', binding), (e: unknown) => (e as { status?: number }).status === 409 && /已归属其他实例/.test((e as Error).message));
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM cloud_command_binding WHERE instance_id='b'").get() as { n: number }).n, 0);
        assert.deepEqual(bridge.registerBindings('a', binding), { accepted: 1 });
        // 新编码第一次声明就归声明它的实例
        assert.deepEqual(bridge.registerBindings('b', { ...binding, nodeId: 'valve' }), { accepted: 1 });
        assert.throws(() => bridge.registerBindings('a', { ...binding, nodeId: 'valve' }), /已归属其他实例/);
    } finally { db.close(); }
});
/**
 * 云端下发的命令体就是 CommandIssueRequestParam：除了 7 个业务字段，还带云端为每条命令生成的
 * commandIdentification（雪花 ID，和信封 head.mid 不是同一个值）。云端按它把回执和下发记录配对，
 * 所以回执必须原样带回它；老版本云端不发这个字段时，才退回用 mid。
 */
function cloudCommand(f: ReturnType<typeof fixture>, mid: ProtocolMid, commandIdentification: unknown): DownlinkCommand {
    const command = f.command(mid);
    return { ...command, body: { ...(command.body as object), commandIdentification } };
}
test('a cloud command carrying commandIdentification is queued and its receipt echoes that id, not the envelope mid', async () => {
    const f = fixture();
    try {
        f.bridge.registerBindings('a', f.binding);
        await f.bridge.receive(cloudCommand(f, '480000000000000101', '1998000000000000777'));
        const lease = f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' });
        assert.ok(lease, '带 commandIdentification 的命令必须入队，不能被当作未声明字段丢弃');
        await f.bridge.complete('a', lease.id, { leaseToken: lease.leaseToken, ok: true, result: { value: 5 } });
        const reply = f.replies.at(-1)!;
        assert.equal(reply.mid, '480000000000000101');
        assert.equal(reply.body.commandIdentification, '1998000000000000777');
        assert.equal(reply.body.errCode, 0);
        assert.equal(f.bridge.list()[0]?.commandIdentification, '1998000000000000777');
    }
    finally { await f.bridge.close(); f.db.close(); }
});
test('a cloud command rejected before execution still answers with the cloud commandIdentification', async () => {
    const f = fixture();
    try {
        await f.bridge.receive(cloudCommand(f, 7, '1998000000000000888'));
        const reply = f.replies.at(-1)!;
        assert.equal(reply.body.errCode, 1);
        assert.equal(reply.body.commandIdentification, '1998000000000000888');
        assert.equal(f.bridge.list()[0]?.status, 'rejected');
    }
    finally { await f.bridge.close(); f.db.close(); }
});
test('a mid outside the retained dedup window is refused with the cloud commandIdentification', async () => {
    const f = fixture({ maxResults: 1 });
    try {
        f.bridge.registerBindings('a', f.binding);
        for (const [mid, id] of [['100', 'c-100'], ['101', 'c-101']] as const) {
            await f.bridge.receive(cloudCommand(f, mid, id));
            const lease = f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' })!;
            await f.bridge.complete('a', lease.id, { leaseToken: lease.leaseToken, ok: true });
        }
        await f.bridge.receive(cloudCommand(f, '100', 'c-100-again'));
        assert.match(f.replies.at(-1)!.body.errMsg, /保留窗口/);
        assert.equal(f.replies.at(-1)!.body.commandIdentification, 'c-100-again');
    }
    finally { await f.bridge.close(); f.db.close(); }
});
test('without commandIdentification (older cloud) receipts keep correlating by the envelope mid', async () => {
    const f = fixture();
    try {
        f.bridge.registerBindings('a', f.binding);
        await f.bridge.receive(f.command('480000000000000202'));
        const lease = f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' })!;
        await f.bridge.complete('a', lease.id, { leaseToken: lease.leaseToken, ok: true });
        assert.equal(f.replies.at(-1)!.body.commandIdentification, '480000000000000202');
        assert.equal(f.bridge.list()[0]?.commandIdentification, '');
    }
    finally { await f.bridge.close(); f.db.close(); }
});
test('commandIdentification must be a plain identifier; other undeclared fields are still refused', async () => {
    const f = fixture();
    try {
        f.bridge.registerBindings('a', f.binding);
        for (const bad of [12345, '', 'has space', 'x'.repeat(129), { id: 1 }])
            await assert.rejects(() => f.bridge.receive(cloudCommand(f, 9, bad)), /commandIdentification/);
        const command = cloudCommand(f, 10, 'c-10');
        await assert.rejects(() => f.bridge.receive({ ...command, body: { ...(command.body as object), extra: 1 } }), /未声明字段：extra/);
        assert.equal(f.bridge.list().length, 0);
    }
    finally { await f.bridge.close(); f.db.close(); }
});
/**
 * 命令经 onCommand 进来时没有调用方接收异常：校验不过的命令要留审计，mid 与网关标识可用时回失败回执，不能无声丢弃。
 */
function subscribe(f: ReturnType<typeof fixture>): (command: DownlinkCommand) => void {
    let deliver: (command: DownlinkCommand) => void = () => { };
    Object.assign(f.cloud, { onCommand: (handler: (command: DownlinkCommand) => void) => { deliver = handler; return () => { }; } });
    f.bridge.start();
    return command => deliver(command);
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
const rejectedAudits = (f: ReturnType<typeof fixture>) => f.db.prepare("SELECT target,result,detail,source,module FROM audit WHERE action='command-rejected'").all() as { target: string; result: string; detail: string; source: string; module: string }[];
test('a cloud command refused by validation leaves an audit entry and a failure receipt instead of vanishing', async () => {
    const f = fixture();
    try {
        const deliver = subscribe(f);
        const command = cloudCommand(f, '480000000000000303', '1998000000000000999');
        deliver({ ...command, body: { ...(command.body as object), futureField: 1 } });
        await settle();
        assert.equal(f.bridge.list().length, 0, '校验不过的命令不入队');
        const reply = f.replies.at(-1)!;
        assert.equal(reply.mid, '480000000000000303');
        assert.equal(reply.gateway, 'gateway');
        assert.equal(reply.body.errCode, 1);
        assert.equal(reply.body.commandIdentification, '1998000000000000999');
        assert.equal(reply.body.deviceIdentification, 'device');
        assert.equal(reply.body.serviceCode, 'control');
        assert.match(reply.body.errMsg, /未声明字段：futureField/);
        const audits = rejectedAudits(f);
        assert.equal(audits.length, 1);
        assert.equal(audits[0]!.target, 'device');
        assert.equal(audits[0]!.result, 'rejected');
        assert.equal(audits[0]!.source, 'cloud');
        assert.equal(audits[0]!.module, 'commands');
        assert.match(audits[0]!.detail, /futureField/);
    }
    finally { await f.bridge.close(); f.db.close(); }
});
test('a refused command whose commandIdentification is malformed is answered by the envelope mid', async () => {
    const f = fixture();
    try {
        const deliver = subscribe(f);
        deliver(cloudCommand(f, '480000000000000404', 'has space'));
        await settle();
        const reply = f.replies.at(-1)!;
        assert.equal(String(reply.body.commandIdentification), '480000000000000404');
        assert.match(reply.body.errMsg, /commandIdentification格式无效/);
        assert.equal(rejectedAudits(f).length, 1);
    }
    finally { await f.bridge.close(); f.db.close(); }
});
test('a downlink with an unusable mid is audited but cannot be answered', async () => {
    const f = fixture();
    try {
        const deliver = subscribe(f);
        deliver({ ...f.command(1), mid: 'not-a-mid' });
        await settle();
        assert.equal(f.replies.length, 0);
        const audits = rejectedAudits(f);
        assert.equal(audits.length, 1);
        assert.match(audits[0]!.detail, /mid必须是精确的正Long整数/);
    }
    finally { await f.bridge.close(); f.db.close(); }
});
test('a valid command delivered through onCommand is queued without a rejection audit', async () => {
    const f = fixture();
    try {
        f.bridge.registerBindings('a', f.binding);
        const deliver = subscribe(f);
        deliver(cloudCommand(f, '480000000000000505', '1998000000000000505'));
        await settle();
        assert.ok(f.bridge.next('a', { consumerId: 'consumer', nodeId: 'device', serviceCode: 'control' }));
        assert.equal(rejectedAudits(f).length, 0);
    }
    finally { await f.bridge.close(); f.db.close(); }
});
