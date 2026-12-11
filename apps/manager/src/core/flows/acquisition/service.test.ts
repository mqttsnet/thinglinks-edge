import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AcquisitionService } from './service.ts';
import { attachAcquisition, readAcquisitions } from './graph.ts';
import { appendFlows } from '../merge.ts';
import { renderBuiltinTemplate } from '../templates/catalog.ts';
import type { FlowNode } from '../types.ts';

const key = Buffer.alloc(32, 9);
const target = { upstream: 'http://fixture', adminRoot: '/', username: 'fixture', password: 'fixture' };
const parameters = { nodeId: 'device-a', serviceCode: 'telemetry', port: 16001 };
function fixture(controlEnabled = false) {
  const recipe = renderBuiltinTemplate('builtin:udp', parameters)!;
  if (controlEnabled) recipe.parameterValues = { ...recipe.parameterValues, downlinkEnabled: true };
  const other: FlowNode[] = [{ id: 'other', type: 'tab', label: 'other' }];
  let flows = [...other, ...attachAcquisition('a', key, recipe, appendFlows([], recipe.flows, id => `a-${id}`))];
  let revision = 1; let response: 'normal' | 'lost' | 'reject' | 'unknown' = 'normal';
  const writes: string[] = [];
  const modules = (recipe.requirements ?? []).map(r => ({ id: r.module, module: r.module, version: r.version, types: r.nodeTypes, enabled: true }));
  const ownedTypes = new Set(modules.flatMap(m => m.types));
  modules.push({ id: 'node-red', module: 'node-red', version: '5.0.7', types: [...new Set(recipe.flows.map(n => n.type))].filter(t => !ownedTypes.has(t)), enabled: true });
  const fetcher = (async (url, init) => {
    if (String(url).endsWith('/auth/token')) return Response.json({ access_token: 'fixture' });
    if (String(url).endsWith('/nodes')) return Response.json(modules);
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      if (body.rev !== `r${revision}`) return new Response('{}', { status: 409 });
      writes.push(new Headers(init.headers).get('node-red-deployment-type')!);
      if (response === 'reject') return new Response('{}', { status: 500 });
      flows = body.flows; revision++;
      if (response === 'unknown') flows = flows.map(n => n.type === 'udp in' ? { ...n, port: '19000' } : n);
      if (response === 'lost' || response === 'unknown') throw Error('fixture transport interrupted');
      return Response.json({ rev: `r${revision}` });
    }
    return Response.json({ rev: `r${revision}`, flows });
  }) as typeof fetch;
  return { service: new AcquisitionService(key, fetcher), id: readAcquisitions('a', key, flows)[0]!.id, writes,
    get flows() { return flows; }, get revision() { return `r${revision}`; },
    change: (fn: (nodes: FlowNode[]) => FlowNode[]) => { flows = fn(flows); revision++; },
    response: (value: typeof response) => { response = value; } };
}

test('启用设备控制的流程不在缺少停控维护机制时被自动重部署', async () => {
  const f = fixture(true);
  const detail = await f.service.detail('a', target, f.id);
  assert.equal(detail.canUpdate, false); assert.match(detail.conflict!, /设备控制/);
  await assert.rejects(f.service.apply('a', target, f.id, {
    action: 'update', parameters: { ...parameters, port: 16002 }, expectedRevision: f.revision,
  }), /停控维护/);
  assert.equal(f.writes.length, 0);
});

test('两阶段部署保留其他节点，使用flows局部部署并回读，然后可恢复上一版', async () => {
  const f = fixture(); const params = { ...parameters, port: 16002 };
  const plan = await f.service.prepare('a', target, f.id, { action: 'update', parameters: params });
  assert.equal(plan.preview.deployable, true); assert.equal(plan.preview.retainedNodeCount, 1);
  assert.ok(plan.preview.changedFields.some(c => c.field === 'port')); assert.equal(f.writes.length, 0);
  await f.service.apply('a', target, f.id, { action: 'update', parameters: params, expectedRevision: plan.preview.revision });
  assert.deepEqual(f.flows[0], { id: 'other', type: 'tab', label: 'other' }); assert.deepEqual(f.writes, ['flows']);
  assert.equal(f.flows.find(n => n.type === 'udp in')?.port, '16002');
  const previous = await f.service.prepare('a', target, f.id, { action: 'rollback' });
  await f.service.apply('a', target, f.id, { action: 'rollback', expectedRevision: previous.preview.revision });
  assert.equal(f.flows.find(n => n.type === 'udp in')?.port, '16001');
});

test('预览后任意流程修改都要求重新预览；不携带revision不能写入', async () => {
  const f = fixture();
  await assert.rejects(f.service.apply('a', target, f.id, { action: 'update', parameters, expectedRevision: undefined }), /预览/);
  const plan = await f.service.prepare('a', target, f.id, { action: 'update', parameters });
  f.change(nodes => [...nodes, { id: 'elsewhere', type: 'comment', z: 'other' }]);
  await assert.rejects(f.service.apply('a', target, f.id, { action: 'update', parameters, expectedRevision: plan.preview.revision }), /预览/);
  assert.equal(f.writes.length, 0);
});

test('丢失部署响应时回读确认，不重试；明确未写入和状态未知分别报告', async () => {
  for (const mode of ['lost', 'reject', 'unknown'] as const) {
    const f = fixture(); f.response(mode);
    const request = f.service.apply('a', target, f.id, { action: 'update', parameters: { ...parameters, port: 16002 }, expectedRevision: f.revision });
    if (mode === 'lost') assert.equal((await request).responseRecovered, true);
    else await assert.rejects(request, mode === 'reject' ? /原采集配置保持不变/ : /尚未确认/);
    assert.equal(f.writes.length, 1);
  }
});

test('共享设备监听端口冲突必须阻断；列表和详情不暴露加密档案及流程内容', async () => {
  const f = fixture(); f.change(nodes => [...nodes, { id: 'other-udp', type: 'udp in', z: 'other', port: '16002' }]);
  const prepared = await f.service.prepare('a', target, f.id, { action: 'update', parameters: { ...parameters, port: 16002 } });
  assert.equal(prepared.preview.deployable, false); assert.match(prepared.preview.note, /端口/);
  const detail = await f.service.detail('a', target, f.id);
  assert.equal('flows' in detail, false); assert.equal('current' in detail, false);
  assert.equal(detail.nodeId, parameters.nodeId);
  assert.deepEqual(await f.service.list('a', target, 'different-device'), []);
});

test('只有回读确认写入后才把部署前后的流程交给采集观察者退役', async () => {
  for (const mode of ['normal', 'lost', 'reject', 'unknown'] as const) {
    const f = fixture(); const before = f.flows; f.response(mode);
    const applied: [FlowNode[], FlowNode[]][] = [];
    const request = f.service.apply('a', target, f.id, { action: 'update', parameters: { ...parameters, port: 16002 }, expectedRevision: f.revision },
      undefined, (previous, current) => { applied.push([previous, current]); });
    if (mode === 'normal' || mode === 'lost') await request; else await assert.rejects(request);
    if (mode === 'normal' || mode === 'lost') {
      assert.equal(applied.length, 1); assert.deepEqual(applied[0]![0], before); assert.deepEqual(applied[0]![1], f.flows);
    } else assert.deepEqual(applied, []);
  }
});
