import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { openDb } from '../../db.ts';
import { InstanceOperationGate } from '../../instance/operation-gate.ts';
import { ProtocolDiagnosticStore } from './store.ts';
import { ProtocolDiagnosticService } from './service.ts';
import { ManagedFlowResponseTooLargeError, type SingleFlowConfig, type InstalledModule } from '../../flows/admin-client.ts';
import type { FlowNode } from '../../flows/types.ts';
const connection = { host: '192.0.2.1', port: 502, unitId: 1, registerType: 'HoldingRegister' as const, address: 0, quantity: 2, clientTimeout: 100, reconnectTimeout: 100 };
function fixture(extraModules: InstalledModule[] = []) {
  const db = openDb(':memory:');
  let now = Date.now();
  let sequence = 0;
  const flows = new Map<string, SingleFlowConfig>();
  let deleted = 0;
  let added = 0;
  let failDelete = false;
  let failList = false;
  let rawGraphOversized = false;
  const listReservations: number[] = [];
  let modules = true;
  let lostResponse = false;
  let ambiguousNoFlow = false;
  let generation = 'generation';
  let runtimeExists = true;
  let runtimeId = 'runtime';
  let running = true;
  let verifyBarrier: Promise<void> | undefined;
  const store = new ProtocolDiagnosticStore(db, { now: () => now });
  const gate = new InstanceOperationGate({ assertAllowed() { } });
  const mod = { module: 'node-red-contrib-modbus', version: '5.60.2', observedVersions: ['5.60.2'], enabled: true, local: false, observedFiles: [], source: 'unknown', health: 'healthy', errors: [], types: ['modbus-client', 'modbus-flex-getter'], nodeSets: [{ id: 'modbus', name: 'modbus', module: 'node-red-contrib-modbus', version: '5.60.2', enabled: true, types: ['modbus-client', 'modbus-flex-getter'], err: '' }] } as InstalledModule;
  const service = new ProtocolDiagnosticService({ store, gate, now: () => now, taskId: () => `task-${++sequence}`, readerId: () => `reader-${sequence}`, generationFor: () => generation, runtime: { async inspect() { return { runtimeId, generation: 'generation', running, callbackReady: true }; }, async exists() { return runtimeExists; } }, admin: { async readModules() { return modules ? [mod, ...extraModules] : []; }, async listFlows(_id, reservedBytes) { listReservations.push(reservedBytes ?? 0); if (failList) throw new Error('private upstream diagnostic'); if (rawGraphOversized) throw new ManagedFlowResponseTooLargeError(); return [...flows.values()].flatMap(f => [{ id: f.id!, type: 'tab' }, ...f.nodes, ...(f.configs ?? [])]) as FlowNode[]; }, async addFlow(_id, f) { assert.equal(store.unfinished().length, 1); added++; if (ambiguousNoFlow) throw new Error('unknown deployment response'); const id = `generated-${added}`; const { configs: _configs, ...tab } = structuredClone(f); flows.set(id, { ...tab, id, nodes: f.nodes.map(n => ({ ...n, z: id })), ...(f.configs?.length ? { configs: f.configs.map(n => ({ ...n, z: id })) } : {}) }); if (lostResponse)
        throw new Error('response lost'); return { id }; }, async getFlow(_id, id) { await verifyBarrier; const f = flows.get(id); if (!f)
        throw Object.assign(new Error('missing'), { status: 404 }); return structuredClone(f); }, async deleteFlow(_id, id) { if (failDelete)
        throw new Error('hidden backend secret'); deleted++; flows.delete(id); } } });
  return { db, store, service, gate, flows, get added() { return added; }, get deleted() { return deleted; }, advance: (ms: number) => { now += ms; }, setFailDelete: (v: boolean) => { failDelete = v; }, setFailList: (v: boolean) => { failList = v; }, setRawGraphOversized: () => { rawGraphOversized = true; }, listReservations, setModules: (v: boolean) => { modules = v; }, setLostResponse: (v: boolean) => { lostResponse = v; }, setAmbiguousNoFlow: () => { ambiguousNoFlow = true; }, setGeneration: (v: string) => { generation = v; }, setRuntimeExists: (v: boolean) => { runtimeExists = v; }, setRuntimeId: (v: string) => { runtimeId = v; }, setRunning: (v: boolean) => { running = v; }, holdVerification: () => { let release!: () => void; verifyBarrier = new Promise<void>(resolve => { release = resolve; }); return () => { verifyBarrier = undefined; release(); }; } };
}
async function until(check: () => boolean) { for (let i = 0; i < 300; i++) {
  if (check())
    return;
  await delay(5);
} assert.fail('condition not reached'); }
test('600-register task grants one whole-round lease and publishes the unchanged result after cleanup', async () => {
  const f = fixture();
  try {
    const before = Date.now();
    const task = await f.service.start('a', { ...connection, quantity: 600, clientTimeout: 1000 }, 'actor');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    const readerId = f.store.get(task.id)!.readerId;
    const lease = f.service.claim('a', task.id, { readerId });
    assert.ok(lease.deadline - before >= 7500, 'lease covers five request deadlines and result reporting');
    assert.ok(task.deadline - before <= 370000, 'overall diagnostic budget stays bounded');
    assert.throws(() => f.service.claim('a', task.id, { readerId }));
    assert.throws(() => f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, registers: Array(125).fill(1), durationMs: 100 }));
    const registers = Array.from({ length: 600 }, (_, index) => index);
    f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, registers, durationMs: 5500 });
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    const complete = f.service.get('a', task.id);
    assert.equal(complete.state, 'succeeded');
    assert.deepEqual(complete.result, { registers, hex: registers.map(value => value.toString(16).padStart(4, '0').toUpperCase()).join(' '), durationMs: 5500 });
    assert.equal(f.added, 1); assert.equal(f.deleted, 1);
    assert.equal(f.store.unfinished().length, 0);
  } finally { await f.service.close(); f.db.close(); }
});

test('oversize register span is rejected before creating a diagnostic task or client', async () => {
  const f = fixture();
  try {
    await assert.rejects(f.service.start('a', { ...connection, quantity: 601 }, 'actor'));
    assert.equal(f.added, 0); assert.equal(f.store.list('a').length, 0);
  } finally { await f.service.close(); f.db.close(); }
});

test('the largest valid timeout budget covers all five blocks and remains below 370 seconds', async () => {
  const f = fixture();
  try {
    const task = await f.service.start('a', { ...connection, quantity: 600, clientTimeout: 60000, reconnectTimeout: 60000 }, 'actor');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    const readerId = f.store.get(task.id)!.readerId;
    const lease = f.service.claim('a', task.id, { readerId });
    assert.equal(lease.deadline - task.createdAt, 303750);
    assert.equal(task.deadline - task.createdAt, 366250);
    assert.equal((await f.service.cancel('a', task.id)).cleanup, 'done');
    assert.equal(f.deleted, 1);
  } finally { await f.service.close(); f.db.close(); }
});

test('a failed multi-block task keeps cleanup responsibility through interruption and cleanup retry', async () => {
  const f = fixture();
  try {
    const task = await f.service.start('a', { ...connection, quantity: 600 }, 'actor');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    const readerId = f.store.get(task.id)!.readerId;
    const lease = f.service.claim('a', task.id, { readerId });
    f.setFailDelete(true);
    f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, errorCode: 'READ_FAILED', durationMs: 1 });
    await until(() => f.service.get('a', task.id).cleanup === 'failed');
    assert.equal(f.service.get('a', task.id).result, undefined);
    assert.equal((new ProtocolDiagnosticStore(f.db).unfinished()[0]!.connection as import('./types.ts').ModbusDiagnosticConnection).quantity, 600);
    const restarted = new ProtocolDiagnosticService({ store: f.store, gate: f.gate, generationFor: () => 'generation',
      admin: {} as import('./service.ts').DiagnosticAdminPort, runtime: {} as import('./service.ts').DiagnosticRuntimePort });
    assert.throws(() => restarted.claim('a', task.id, { readerId }));
    assert.throws(() => restarted.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, registers: Array(600).fill(2), durationMs: 1 }));
    await restarted.close();
    f.setFailDelete(false);
    await f.service.recover();
    assert.equal(f.service.get('a', task.id).cleanup, 'done');
    assert.equal(f.service.get('a', task.id).state, 'failed');
    assert.equal(f.added, 1); assert.equal(f.deleted, 1);
  } finally { await f.service.close(); f.db.close(); }
});
test('read is claimed once, scoped, validated, and success follows confirmed single-tab cleanup', async () => {
  const f = fixture();
  try {
    const task = await f.service.start('a', connection, 'actor');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    assert.equal(f.gate.current('a'), 'protocol-read');
    const readerId = f.store.get(task.id)!.readerId;
    assert.throws(() => f.service.claim('b', task.id, { readerId }));
    const lease = f.service.claim('a', task.id, { readerId });
    assert.throws(() => f.service.claim('a', task.id, { readerId }));
    assert.throws(() => f.service.complete('a', task.id, { readerId, ...lease, registers: [1], durationMs: 1 }));
    f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, registers: [1, 65535], durationMs: 2 });
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    assert.deepEqual(f.service.get('a', task.id).result, { registers: [1, 65535], hex: '0001 FFFF', durationMs: 2 });
    assert.equal(f.service.get('a', task.id).state, 'succeeded');
    assert.equal(f.deleted, 1);
    assert.equal(f.added, 1);
    assert.equal(f.gate.current('a'), undefined);
  }
  finally {
    await f.service.close();
    f.db.close();
  }
});
test('failed cleanup remains durable and blocks another read; DELETE retries cleanup without reread', async () => {
  const f = fixture();
  try {
    const t = await f.service.start('a', connection, 'actor');
    await until(() => f.service.get('a', t.id).state === 'connecting');
    f.setFailDelete(true);
    const r = await f.service.cancel('a', t.id);
    assert.equal(r.state, 'cleanup-required');
    assert.equal(r.cleanup, 'failed');
    assert.equal(JSON.stringify(r).includes('hidden backend'), false);
    await assert.rejects(f.service.start('a', connection, 'actor'));
    f.setFailDelete(false);
    assert.equal((await f.service.cancel('a', t.id)).state, 'cancelled');
    assert.equal(f.added, 1);
  }
  finally {
    await f.service.close();
    f.db.close();
  }
});
test('changed flow is never deleted and startup recovery never adds or claims', async () => {
  const f = fixture();
  try {
    const t = await f.service.start('a', connection, 'actor');
    await until(() => f.service.get('a', t.id).state === 'connecting');
    const flow = [...f.flows.values()][0]!;
    flow.nodes[0]!.name = 'operator changed';
    assert.equal((await f.service.cancel('a', t.id)).state, 'cleanup-required');
    assert.equal(f.deleted, 0);
    await f.service.recover();
    assert.equal(f.added, 1);
    assert.equal(f.deleted, 0);
  }
  finally {
    await f.service.close();
    f.db.close();
  }
});
test('missing loaded fixed component never deploys', async () => {
  const f = fixture();
  try {
    f.setModules(false);
    const t = await f.service.start('a', connection, 'actor');
    await until(() => f.service.get('a', t.id).cleanup === 'done');
    assert.equal(f.service.get('a', t.id).error?.code, 'COMPONENT_UNAVAILABLE');
    assert.equal(f.added, 0);
  }
  finally {
    await f.service.close();
    f.db.close();
  }
});
test('expired lease cannot report, and task deadline cleans without a second claim', async () => {
  const f = fixture();
  try {
    const t = await f.service.start('a', connection, 'actor');
    await until(() => f.service.get('a', t.id).state === 'connecting');
    const readerId = f.store.get(t.id)!.readerId;
    const lease = f.service.claim('a', t.id, { readerId });
    f.advance(200000);
    assert.throws(() => f.service.complete('a', t.id, { readerId, leaseToken: lease.leaseToken, registers: [1, 2], durationMs: 1 }));
    await until(() => f.service.get('a', t.id).cleanup === 'done');
    assert.equal(f.service.get('a', t.id).error?.code, 'READ_TIMEOUT');
    assert.equal(f.added, 1);
  }
  finally {
    await f.service.close();
    f.db.close();
  }
});
test('external references fence cleanup until removed, with no change to the foreign tab', async () => {
  const f = fixture();
  try {
    const t = await f.service.start('a', connection, 'actor');
    await until(() => f.service.get('a', t.id).state === 'connecting');
    const own = [...f.flows.values()][0]!;
    const configId = own.configs![0]!.id;
    f.flows.set('business', { id: 'business', nodes: [{ id: 'consumer', type: 'modbus-getter', z: 'business', server: configId }] });
    assert.equal((await f.service.cancel('a', t.id)).error?.code, 'FLOW_CHANGED');
    assert.equal(f.deleted, 0);
    f.flows.get('business')!.nodes[0]!.server = 'independent-client';
    assert.equal((await f.service.cancel('a', t.id)).cleanup, 'done');
    assert.equal(f.flows.has('business'), true);
  }
  finally {
    await f.service.close();
    f.db.close();
  }
});
test('lost add response discovers only the fingerprinted tab and never retries deployment', async () => {
  const f = fixture();
  try {
    f.setLostResponse(true);
    const t = await f.service.start('a', connection, 'actor');
    await until(() => f.service.get('a', t.id).cleanup === 'done');
    assert.equal(f.added, 1);
    assert.equal(f.deleted, 1);
    assert.equal(f.service.get('a', t.id).state, 'failed');
  }
  finally {
    await f.service.close();
    f.db.close();
  }
});
test('a changed generation remains fenced even when its original runtime is gone', async () => {
  const f = fixture();
  try {
    const t = await f.service.start('a', connection, 'actor');
    await until(() => f.service.get('a', t.id).state === 'connecting');
    await assert.rejects(f.gate.run('a', 'proxy-write', async () => { }));
    const readerId = f.store.get(t.id)!.readerId;
    f.setGeneration('replacement-generation');
    assert.throws(() => f.service.claim('a', t.id, { readerId }));
    assert.equal((await f.service.cancel('a', t.id)).error?.code, 'INSTANCE_CHANGED');
    assert.equal(f.deleted, 0);
    f.setRuntimeExists(false);
    assert.equal((await f.service.cancel('a', t.id)).cleanup, 'failed');
    assert.equal(f.deleted, 0);
  }
  finally {
    await f.service.close();
    f.db.close();
  }
});


test('a callback before verified deployment is retryable and cancellation during preparation never grants a read',async()=>{
 const f=fixture();const release=f.holdVerification();try{const t=await f.service.start('a',connection,'actor');await until(()=>f.added===1);const readerId=f.store.get(t.id)!.readerId;assert.throws(()=>f.service.claim('a',t.id,{readerId}),(error:unknown)=>(error as {status?:number}).status===503);const cancelling=f.service.cancel('a',t.id);assert.throws(()=>f.service.claim('a',t.id,{readerId}),(error:unknown)=>(error as {status?:number}).status===409);release();assert.equal((await cancelling).state,'cancelled');assert.equal(f.added,1);assert.equal(f.deleted,1);}finally{release();await f.service.close();f.db.close();}
});


test('an uncertain add response with no visible nodes cannot be reported as cleaned',async()=>{
 const f=fixture();try{f.setAmbiguousNoFlow();const t=await f.service.start('a',connection,'actor');await until(()=>f.service.get('a',t.id).cleanup==='failed');assert.equal(f.service.get('a',t.id).state,'cleanup-required');assert.equal((await f.service.cancel('a',t.id)).cleanup,'failed');assert.equal(f.added,1);assert.equal(f.deleted,0);f.setRuntimeExists(false);assert.equal((await f.service.cancel('a',t.id)).cleanup,'failed');}finally{await f.service.close();f.db.close();}
});


test('same-generation rebuild must actually delete the persisted temporary tab before declaring cleanup complete',async()=>{
 const f=fixture();try{const t=await f.service.start('a',connection,'actor');await until(()=>f.service.get('a',t.id).state==='connecting');f.setFailDelete(true);assert.equal((await f.service.cancel('a',t.id)).cleanup,'failed');f.setRuntimeExists(false);f.setRuntimeId('replacement-runtime');f.setFailDelete(false);assert.equal((await f.service.cancel('a',t.id)).cleanup,'done');assert.equal(f.deleted,1);assert.equal(f.flows.size,0);assert.equal(f.added,1);}finally{await f.service.close();f.db.close();}
});
test('removed runtime with stopped replacement cannot prove persistent flow cleanup',async()=>{
 const f=fixture();try{const t=await f.service.start('a',connection,'actor');await until(()=>f.service.get('a',t.id).state==='connecting');f.setRuntimeExists(false);f.setRuntimeId('replacement-runtime');f.setRunning(false);assert.equal((await f.service.cancel('a',t.id)).cleanup,'failed');assert.equal(f.flows.size,1);assert.equal(f.deleted,0);}finally{await f.service.close();f.db.close();}
});

test('a freshly constructed service cannot grant a saved task before recovery has run',async()=>{
 const f=fixture();try{const t=await f.service.start('a',connection,'actor');await until(()=>f.service.get('a',t.id).state==='connecting');const restarted=new ProtocolDiagnosticService({store:f.store,gate:f.gate,generationFor:()=> 'generation',admin:{} as import('./service.ts').DiagnosticAdminPort,runtime:{} as import('./service.ts').DiagnosticRuntimePort});assert.throws(()=>restarted.claim('a',t.id,{readerId:f.store.get(t.id)!.readerId}),(error:unknown)=>(error as {status?:number}).status===409);await restarted.close();await f.service.cancel('a',t.id);}finally{await f.service.close();f.db.close();}
});

test('expired read lease cleans promptly even when the connection budget has time remaining',async()=>{
 const f=fixture();try{const t=await f.service.start('a',{...connection,reconnectTimeout:60000},'actor');await until(()=>f.service.get('a',t.id).state==='connecting');const lease=f.service.claim('a',t.id,{readerId:f.store.get(t.id)!.readerId});f.advance(3000);assert.ok(t.deadline>lease.deadline+30000);await until(()=>f.service.get('a',t.id).cleanup==='done');assert.equal(f.service.get('a',t.id).error?.code,'READ_TIMEOUT');assert.equal(f.deleted,1);}finally{await f.service.close();f.db.close();}
});


test('unreadable existing graph fails before addFlow and never grants a read lease', async () => {
  const f = fixture();
  try {
    f.setFailList(true);
    const task = await f.service.start('a', connection, 'actor');
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    const result = f.service.get('a', task.id);
    assert.equal(result.state, 'failed');
    assert.equal(result.error?.code, 'FLOW_GRAPH_UNREADABLE');
    assert.equal(f.added, 0);
    assert.equal(f.deleted, 0);
    assert.equal(f.store.get(task.id)?.deployAttempted, false);
    assert.throws(() => f.service.claim('a', task.id, { readerId: f.store.get(task.id)!.readerId }));
    assert.equal(JSON.stringify(result).includes('private upstream'), false);
  } finally { await f.service.close(); f.db.close(); }
});
test('oversize and near-limit existing graphs leave room for the full temporary tab before creating a connection', async () => {
  for (const size of [1_048_577, 1_048_576 - 1000]) {
    const f = fixture();
    try {
      f.flows.set('business', { id: 'business', nodes: [{ id: 'business-node', type: 'function', z: 'business', func: 'x'.repeat(size) }] });
      const task = await f.service.start('a', connection, 'actor');
      await until(() => f.service.get('a', task.id).cleanup === 'done');
      assert.equal(f.service.get('a', task.id).error?.code, 'FLOW_GRAPH_TOO_LARGE');
      assert.equal(f.added, 0);
      assert.equal(f.deleted, 0);
      assert.equal(f.flows.size, 1);
      assert.equal(f.store.get(task.id)?.deployAttempted, false);
      assert.ok(f.listReservations[0]! > 16384);
      assert.throws(() => f.service.claim('a', task.id, { readerId: f.store.get(task.id)!.readerId }));
    } finally { await f.service.close(); f.db.close(); }
  }
});


test('strict raw graph byte-limit errors are reported as capacity failure without deploying a client', async () => {
  const f = fixture();
  try {
    f.setRawGraphOversized();
    const task = await f.service.start('a', connection, 'actor');
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    assert.equal(f.service.get('a', task.id).error?.code, 'FLOW_GRAPH_TOO_LARGE');
    assert.equal(f.added, 0);
    assert.equal(f.store.get(task.id)?.deployAttempted, false);
  } finally { await f.service.close(); f.db.close(); }
});

function sampleModule(module: string, version: string, types: string[]): InstalledModule {
  return { module, version, observedVersions: [version], enabled: true, local: false, observedFiles: [], source: 'unknown', health: 'healthy', errors: [], types,
    nodeSets: [{ id: module, name: module, module, version, enabled: true, types, err: '' }] } as InstalledModule;
}
test('S7 task uses a scoped single lease, validates raw identity and waits for dedicated-tab cleanup', async () => {
  const f = fixture([sampleModule('node-red-contrib-s7', '3.1.3', ['s7 endpoint', 's7 in', 's7 control'])]);
  try {
    const task = await f.service.startProtocol('a', 's7', { host: '192.0.2.1', points: [{ source: 'DB1,REAL0', dataType: 'number' }] }, 'actor');
    assert.equal(task.protocol, 's7');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    const readerId = f.store.get(task.id)!.readerId, lease = f.service.claim('a', task.id, { readerId });
    assert.throws(() => f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 1, points: [{ source: 'DB2,REAL0', dataType: 'number', raw: 3, quality: 'good' }] }));
    f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 1, points: [{ source: 'DB1,REAL0', dataType: 'number', raw: 3, quality: 'good' }] });
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    assert.equal(f.service.get('a', task.id).state, 'succeeded'); assert.equal(f.deleted, 1);
    assert.throws(() => f.service.claim('a', task.id, { readerId }));
  } finally { await f.service.close(); f.db.close(); }
});
test('an S7 range rejection completes with per-point results and a summary; rejection is S7-only and exclusive', async () => {
  const f = fixture([sampleModule('node-red-contrib-s7', '3.1.3', ['s7 endpoint', 's7 in', 's7 control'])]);
  try {
    const points = [{ source: 'DB1,REAL0', dataType: 'number' }, { source: 'DB1,REAL100', dataType: 'number' }];
    const task = await f.service.startProtocol('a', 's7', { host: '192.0.2.1', points }, 'actor');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    const readerId = f.store.get(task.id)!.readerId, lease = f.service.claim('a', task.id, { readerId });
    const rejected = { area: 132, db: '1', address: 100, length: 4, reason: 'Invalid address' };
    assert.throws(() => f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 1, rejected, points: [] }));
    assert.throws(() => f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 1, rejected, errorCode: 'READ_FAILED' }));
    assert.throws(() => f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 1, rejected: { ...rejected, reason: 'socket hang up' } }));
    f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 1, rejected });
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    const done = f.service.get('a', task.id);
    assert.equal(done.state, 'succeeded');
    const result = done.result as { points: { quality: string; error?: unknown }[]; summary: unknown };
    assert.deepEqual(result.points.map(point => point.quality), ['unread', 'bad']);
    assert.deepEqual(result.points[1]!.error, { code: 'address', detail: 'Invalid address' });
    assert.deepEqual(result.summary, { good: 0, bad: 1, unread: 1 });
  } finally { await f.service.close(); f.db.close(); }
});
test('rejections are refused for OPC UA', async () => {
  const f = fixture([sampleModule('node-red-contrib-opcua', '0.2.355', ['OpcUa-Endpoint', 'OpcUa-Client'])]);
  try {
    const task = await f.service.startProtocol('a', 'opcua', { endpoint: 'opc.tcp://192.0.2.1:4840', points: [{ source: 'ns=1;i=12', dataType: 'Double' }] }, 'actor');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    const readerId = f.store.get(task.id)!.readerId, lease = f.service.claim('a', task.id, { readerId });
    assert.throws(() => f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 1, rejected: { area: 132, db: 1, address: 0, length: 4, reason: 'Invalid address' } }));
    f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 1, points: [{ source: 'ns=1;i=12', dataType: 'Double', quality: 'bad', status: 'BadNodeIdUnknown' }] });
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    const done = f.service.get('a', task.id);
    assert.equal(done.state, 'succeeded');
    assert.deepEqual((done.result as { summary: unknown }).summary, { good: 0, bad: 1, unread: 0 });
  } finally { await f.service.close(); f.db.close(); }
});
test('OPC UA interruption preserves protocol and cleanup responsibility without replaying its read', async () => {
  const f = fixture([sampleModule('@tier0/opcua-client', '0.6.0', ['tier0-opcua-connection', 'tier0-opcua-read'])]);
  try {
    const task = await f.service.startProtocol('a', 'opcua', { endpoint: 'opc.tcp://192.0.2.1:4840', driver: 'tier0', points: [{ source: 'ns=1;i=12', dataType: 'Double' }] }, 'actor');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    f.setFailDelete(true); await f.service.close();
    assert.equal(f.store.get(task.id)!.protocol, 'opcua'); assert.equal(f.service.get('a', task.id).state, 'cleanup-required');
    f.setFailDelete(false); await f.service.recover();
    assert.equal(f.service.get('a', task.id).state, 'failed'); assert.equal(f.added, 1); assert.equal(f.deleted, 1);
  } finally { await f.service.close(); f.db.close(); }
});
test('missing S7 control node prevents deployment even when cyclic input nodes are healthy', async () => {
  const f = fixture([sampleModule('node-red-contrib-s7', '3.1.3', ['s7 endpoint', 's7 in'])]);
  try {
    const task = await f.service.startProtocol('a', 's7', { host: '192.0.2.1', points: [{ source: 'DB1,REAL0', dataType: 'number' }] }, 'actor');
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    assert.equal(f.service.get('a', task.id).error?.code, 'COMPONENT_UNAVAILABLE'); assert.equal(f.added, 0);
  } finally { await f.service.close(); f.db.close(); }
});

test('sparse point task persists selected group and only completes the whole selected native response', async () => {
  const f = fixture();
  try {
    const input = { host: '192.0.2.1', points: [{ source: '0', dataType: 'uint16be', functionCode: '3' }, { source: '100', dataType: 'boolean', functionCode: '1' }] };
    const plan = f.service.planPoints(input);
    const task = await f.service.startProtocol('a', 'modbus-points', { ...input, groupKey: plan.groups[1]!.id }, 'actor');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    const readerId = f.store.get(task.id)!.readerId, lease = f.service.claim('a', task.id, { readerId });
    assert.throws(() => f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 1, blocks: [{ unitId: 1, functionCode: '1', address: 100, values: [2] }] }));
    f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 1, blocks: [{ unitId: 1, functionCode: '1', address: 100, values: [true] }] });
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    const final = f.service.get('a', task.id);
    assert.equal(final.protocol, 'modbus-points');
    if (final.protocol !== 'modbus-points') assert.fail('protocol mismatch');
    assert.deepEqual(final.result?.points, [{ source: '100', dataType: 'boolean', raw: true, value: true, quality: 'good', unitId: 1, functionCode: '1', pointIndex: 1 }]);
    assert.equal(f.deleted, 1);
  } finally { await f.service.close(); f.db.close(); }
});

const coapTemplate = { templateId: 'builtin:coap', parameters: { nodeId: 'dev-01', serviceCode: 'telemetry', host: '192.0.2.70',
  points: [{ source: '/env#temperature', property: 'temp', dataType: 'number', scale: 1, offset: 0 }, { source: '/status', property: 'status', dataType: 'string', scale: 1, offset: 0 }] } };
test('a native template trial needs no extra component and maps reported aliases back to the point table', async () => {
  const f = fixture();
  try {
    f.setModules(false);
    const task = await f.service.startProtocol('a', 'template', coapTemplate, 'actor');
    assert.equal(task.protocol, 'template');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    const readerId = f.store.get(task.id)!.readerId, lease = f.service.claim('a', task.id, { readerId });
    assert.throws(() => f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 1, values: {}, points: [] }), /试读回报格式无效/);
    assert.throws(() => f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 1, values: {}, errorDetail: 'x' }), /试读回报格式无效/);
    f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 30, values: { raw_0: 21.5 }, failures: ['COAP_ERROR: 1 项读取失败：/status（4.04 Not Found）'] });
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    const done = f.service.get('a', task.id);
    assert.equal(done.state, 'succeeded'); assert.equal(f.deleted, 1);
    assert.deepEqual(done.result, { durationMs: 30, summary: { good: 1, bad: 1, unread: 0 }, points: [
      { source: '/env#temperature', dataType: 'number', pointIndex: 0, raw: 21.5, quality: 'good' },
      { source: '/status', dataType: 'string', pointIndex: 1, quality: 'bad', error: { code: 'device', detail: '/status（4.04 Not Found）' } }] });
  } finally { await f.service.close(); f.db.close(); }
});

test('a template trial failure keeps the state machine text; a shared UDP port never deploys', async () => {
  const f = fixture();
  try {
    const task = await f.service.startProtocol('a', 'template', coapTemplate, 'actor');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    const readerId = f.store.get(task.id)!.readerId, lease = f.service.claim('a', task.id, { readerId });
    f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 5000, errorCode: 'READ_TIMEOUT', errorDetail: 'COAP_TIMEOUT: /env 在 5000 毫秒内无应答\u0007' });
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    const failed = f.service.get('a', task.id);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.error?.code, 'READ_TIMEOUT');
    assert.match(failed.error!.message, /^未在规定时间收到试读结果.*设备侧信息：COAP_TIMEOUT: \/env 在 5000 毫秒内无应答$/);
    f.flows.set('deployed', { id: 'deployed', label: 'CoAP', nodes: [{ id: 'u', type: 'udp in', z: 'deployed', port: '56830' }], configs: [] });
    const blocked = await f.service.startProtocol('a', 'template', coapTemplate, 'actor');
    await until(() => f.service.get('a', blocked.id).cleanup === 'done');
    assert.deepEqual([f.service.get('a', blocked.id).state, f.service.get('a', blocked.id).error?.code, f.added], ['failed', 'UDP_PORT_IN_USE', 1]);
  } finally { await f.service.close(); f.db.close(); }
});

const snmpTemplate = { templateId: 'builtin:snmp', parameters: { nodeId: 'ups-01', serviceCode: 'telemetry', host: '192.0.2.90',
  points: [{ source: '1.3.6.1.2.1.1.3.0', property: 'uptime', dataType: 'number', scale: 0.01, offset: 0 }] } };
test('an SNMP template trial needs the installed SNMP component and nothing from the platform package', async () => {
  const missing = fixture([sampleModule('node-red-contrib-s7', '3.1.3', ['s7 endpoint', 's7 in', 's7 control'])]);
  try {
    const task = await missing.service.startProtocol('a', 'template', snmpTemplate, 'actor');
    await until(() => missing.service.get('a', task.id).cleanup === 'done');
    assert.equal(missing.service.get('a', task.id).error?.code, 'COMPONENT_UNAVAILABLE'); assert.equal(missing.added, 0);
  } finally { await missing.service.close(); missing.db.close(); }
  const f = fixture([sampleModule('node-red-node-snmp', '2.1.0', ['snmp'])]);
  try {
    const task = await f.service.startProtocol('a', 'template', snmpTemplate, 'actor');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    assert.equal(f.added, 1);
    const readerId = f.store.get(task.id)!.readerId, lease = f.service.claim('a', task.id, { readerId });
    f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 8, values: { raw_0: 4711 }, failures: [] });
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    const done = f.service.get('a', task.id);
    if (done.protocol !== 'template') assert.fail('protocol mismatch');
    assert.deepEqual(done.result?.points, [{ source: '1.3.6.1.2.1.1.3.0', dataType: 'number', pointIndex: 0, raw: 4711, quality: 'good' }]);
  } finally { await f.service.close(); f.db.close(); }
});

const mqttTemplate = { templateId: 'builtin:mqtt', parameters: { nodeId: 'meter-01', serviceCode: 'telemetry', host: '192.0.2.110', topic: 'plant/meter01/telemetry',
  points: [{ source: 'v', property: 'voltage', dataType: 'number', scale: 0.1, offset: 0 }, { source: 'a', property: 'current', dataType: 'number', scale: 1, offset: 0 }] } };
const udpTemplate = { templateId: 'builtin:udp', parameters: { nodeId: 'gw-01', serviceCode: 'telemetry', port: 15002, format: 'binary',
  points: [{ source: '0', property: 'a', dataType: 'uint16be', scale: 1, offset: 0 }, { source: '2', property: 'b', dataType: 'uint16be', scale: 1, offset: 0 }] } };
test('a push template trial deploys its own broker connection, keys values by row and never shares a listening port', async () => {
  const f = fixture();
  try {
    const task = await f.service.startProtocol('a', 'template', mqttTemplate, 'actor');
    await until(() => f.service.get('a', task.id).state === 'connecting');
    const deployed = [...f.flows.values()][0]!;
    assert.deepEqual(deployed.configs?.map(node => [node.type, node.clientid]), [['mqtt-broker', '']]);
    const readerId = f.store.get(task.id)!.readerId, lease = f.service.claim('a', task.id, { readerId });
    f.service.complete('a', task.id, { readerId, leaseToken: lease.leaseToken, durationMs: 900, values: { 0: 231.5 }, failures: [] });
    await until(() => f.service.get('a', task.id).cleanup === 'done');
    const done = f.service.get('a', task.id);
    if (done.protocol !== 'template') assert.fail('protocol mismatch');
    assert.deepEqual(done.result?.points.map(p => [p.source, p.quality, p.raw ?? p.error?.detail]), [['v', 'good', 231.5], ['a', 'bad', '收到的数据中没有这个字段']]);
    assert.equal(f.deleted, 1, 'the tab and its broker config are removed together');

    const udp = await f.service.startProtocol('a', 'template', udpTemplate, 'actor');
    await until(() => f.service.get('a', udp.id).state === 'connecting');
    const reader = f.store.get(udp.id)!.readerId, udpLease = f.service.claim('a', udp.id, { readerId: reader });
    f.service.complete('a', udp.id, { readerId: reader, leaseToken: udpLease.leaseToken, durationMs: 4, values: { 0: 7 }, failures: [], frameBytes: 2 });
    await until(() => f.service.get('a', udp.id).cleanup === 'done');
    const short = f.service.get('a', udp.id);
    if (short.protocol !== 'template') assert.fail('protocol mismatch');
    assert.deepEqual(short.result?.points[1]?.error, { code: 'address', detail: '收到的报文只有 2 字节，读不到偏移 2 起的 2 字节' });

    f.flows.set('deployed', { id: 'deployed', label: 'UDP', nodes: [{ id: 'u', type: 'udp in', z: 'deployed', port: '15002' }], configs: [] });
    const blocked = await f.service.startProtocol('a', 'template', udpTemplate, 'actor');
    await until(() => f.service.get('a', blocked.id).cleanup === 'done');
    assert.deepEqual([f.service.get('a', blocked.id).error?.code, f.added], ['LISTEN_PORT_IN_USE', 2]);
  } finally { await f.service.close(); f.db.close(); }
});
