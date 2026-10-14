import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderBuiltinTemplate } from '../templates/catalog.ts';
import { appendFlows } from '../merge.ts';
import type { FlowNode } from '../types.ts';
import { attachAcquisition, readAcquisitions, prepareAcquisitionUpdate, acquisitionConflict, ACQUISITION_FIELD } from './graph.ts';

const key = Buffer.alloc(32, 7);
const template = (port = 16001) => renderBuiltinTemplate('builtin:udp', { nodeId: 'device-a', serviceCode: 'telemetry', port })!;
function fixture() {
  const source = template();
  const other: FlowNode[] = [{ id: 'other', type: 'tab', label: 'Other device' }, { id: 'other-node', type: 'debug', z: 'other', wires: [] }];
  const all = appendFlows(other, source.flows, id => `owned-${id}`);
  return { other, flows: [...other, ...attachAcquisition('line-a', key, source, all.slice(other.length))] };
}

test('部署档案加密且绑定实例；更新仅改变这一采集，稳定ID且保留其他设备', () => {
  const { flows, other } = fixture();
  const [record] = readAcquisitions('line-a', key, flows);
  assert.ok(record); assert.equal(record.nodeId, 'device-a');
  assert.equal(readAcquisitions('line-b', key, flows).length, 0);
  const tab = flows.find(n => n.type === 'tab' && n.id !== 'other')!;
  assert.equal(typeof tab[ACQUISITION_FIELD], 'string');
  assert.equal(String(tab[ACQUISITION_FIELD]).includes('device-a'), false);
  const changed = prepareAcquisitionUpdate('line-a', key, flows, record.id, template(16002));
  assert.deepEqual(changed.flows.slice(0, 2), other);
  assert.deepEqual(changed.flows.map(n => n.id), flows.map(n => n.id));
  assert.equal(changed.flows.find(n => n.type === 'udp in')?.port, '16002');
  assert.equal(readAcquisitions('line-a', key, changed.flows)[0]?.canRollback, true);
});

test('手工编辑、节点缺失、额外节点及其他流程共享配置都拒绝覆盖', () => {
  const { flows } = fixture(); const [record] = readAcquisitions('line-a', key, flows); assert.ok(record);
  for (const changed of [
    flows.map(n => n.type === 'udp in' ? { ...n, port: '18000' } : n),
    flows.filter(n => n.type !== 'udp in'),
    [...flows, { id: 'handmade', type: 'debug', z: record.tabId }],
    [...flows, { id: 'shared', type: 'status', z: 'other', scope: [flows.find(n => n.type === 'udp in')!.id] }],
  ]) {
    assert.ok(acquisitionConflict(changed, record));
    assert.throws(() => prepareAcquisitionUpdate('line-a', key, changed, record.id, template(16002)), /修改|引用|缺失/);
  }
});

test('预览不修改输入，不能改设备身份；恢复上一版仍保留其他流程', () => {
  const { flows, other } = fixture(); const before = JSON.stringify(flows);
  const [record] = readAcquisitions('line-a', key, flows); assert.ok(record);
  const update = prepareAcquisitionUpdate('line-a', key, flows, record.id, template(16002));
  assert.equal(JSON.stringify(flows), before);
  const rollback = prepareAcquisitionUpdate('line-a', key, update.flows, record.id);
  assert.equal(rollback.flows.find(n => n.type === 'udp in')?.port, '16001');
  assert.deepEqual(rollback.flows.slice(0, 2), other);
  const another = renderBuiltinTemplate('builtin:udp', { nodeId: 'device-b', serviceCode: 'telemetry', port: 16003 })!;
  assert.throws(() => prepareAcquisitionUpdate('line-a', key, flows, record.id, another), /设备标识/);
  assert.throws(() => prepareAcquisitionUpdate('line-a', key, flows, record.id), /上一版/);
});

test('档案篡改不可读，节点对象字段顺序或返回数组顺序变化不算人工修改', () => {
  const { flows } = fixture(); const [record] = readAcquisitions('line-a', key, flows); assert.ok(record);
  assert.equal(acquisitionConflict([...flows].reverse().map(n => Object.fromEntries(Object.entries(n).reverse()) as typeof n), record), null);
  const tampered = flows.map(n => n.id === record.tabId ? { ...n, [ACQUISITION_FIELD]: `${String(n[ACQUISITION_FIELD])}x` } : n);
  assert.equal(readAcquisitions('line-a', key, tampered).length, 0);
  assert.throws(() => prepareAcquisitionUpdate('line-a', key, tampered, record.id, template()), /档案/);
});

test('300点多服务的参数和上一版可完整保存，不改变同名属性的服务归属', () => {
  const points = Array.from({ length: 300 }, (_, i) => ({ source: `point_${i}`, property: `point_${i % 150}`,
    serviceCode: i < 150 ? 'boiler' : 'cooling', dataType: 'number', scale: 1, offset: 0 }));
  const before = renderBuiltinTemplate('builtin:udp', { nodeId: 'device-a', port: 16001, points })!;
  const flows = attachAcquisition('line-a', key, before, appendFlows([], before.flows));
  const [record] = readAcquisitions('line-a', key, flows); assert.ok(record);
  const after = renderBuiltinTemplate('builtin:udp', { nodeId: 'device-a', port: 16001,
    points: points.map((p, i) => i === 150 ? { ...p, scale: 2 } : p) })!;
  const changed = prepareAcquisitionUpdate('line-a', key, flows, record.id, after);
  assert.deepEqual(changed.record.current.parameters.points, after.parameterValues!.points);
  const restored = prepareAcquisitionUpdate('line-a', key, changed.flows, record.id);
  assert.deepEqual(restored.record.current.parameters.points, before.parameterValues!.points);
});
