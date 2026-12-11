import { getFlowSnapshot, setFlowSnapshot, AdminApiError, type AdminTarget, type FetchLike } from '../admin-client.ts';
import { prepareFlowDeployment } from '../deployment.ts';
import { getBuiltinTemplate, renderBuiltinTemplate } from '../templates/catalog.ts';
import { listenerConflicts } from '../listeners.ts';
import { checkCachedTemplateModelMappings } from '../templates/model-mapping.ts';
import type { ProductModel } from '../../cloud/model-client.ts';
import { AcquisitionConflictError, acquisitionConflict, flowFingerprint, readAcquisitions, prepareAcquisitionUpdate,
  type AcquisitionRecord } from './graph.ts';
import type { FlowNode } from '../types.ts';

function publicRecord(record: AcquisitionRecord, flows: FlowNode[]) {
  const current = getBuiltinTemplate(record.current.templateId);
  const conflict = acquisitionConflict(flows, record) ?? (record.current.parameters.downlinkEnabled === true
    ? '此流程已启用设备控制，不能在缺少停控维护保护时自动更新；请先在编辑器安排维护。' : null);
  return { id: record.id, nodeId: record.nodeId, name: record.current.templateName, updatedAt: record.updatedAt,
    templateId: record.current.templateId, templateRevision: record.current.templateRevision,
    canRollback: record.canRollback && !conflict && record.previous?.parameters.downlinkEnabled !== true
      && current?.revision === record.previous?.templateRevision, conflict,
    canUpdate: !conflict && current?.revision === record.current.templateRevision };
}
function findRecord(records: AcquisitionRecord[], id: string): AcquisitionRecord {
  const found = records.filter(r => r.id === id);
  if (found.length !== 1) throw new AcquisitionConflictError('采集档案不存在、重复或不可校验，请刷新后核对');
  return found[0]!;
}
export class AcquisitionService {
  readonly key: Buffer;
  readonly fetch: FetchLike;
  constructor(key: Buffer, fetchImpl: FetchLike = fetch) { this.key = key; this.fetch = fetchImpl; }
  async list(instanceId: string, target: AdminTarget, nodeId?: string) {
    const snapshot = await getFlowSnapshot(target, this.fetch);
    return readAcquisitions(instanceId, this.key, snapshot.flows)
      .filter(r => !nodeId || r.nodeId === nodeId).map(r => publicRecord(r, snapshot.flows));
  }
  async detail(instanceId: string, target: AdminTarget, id: string) {
    const snapshot = await getFlowSnapshot(target, this.fetch);
    const record = findRecord(readAcquisitions(instanceId, this.key, snapshot.flows), id);
    const template = getBuiltinTemplate(record.current.templateId);
    const { flows: _flows, ...metadata } = template ?? { flows: [] };
    return { ...publicRecord(record, snapshot.flows), parameters: record.current.parameters,
      template: template && template.revision === record.current.templateRevision ? { ...metadata,
        parameterValues: record.current.parameters } : null };
  }
  async prepare(instanceId: string, target: AdminTarget, id: string,
    input: { action: 'update' | 'rollback'; parameters?: unknown; expectedRevision?: unknown },
    getModel: (product: string, version: string) => ProductModel | undefined = () => undefined) {
    const before = await getFlowSnapshot(target, this.fetch);
    if (input.expectedRevision !== undefined && input.expectedRevision !== before.rev) {
      throw new AdminApiError('实例流程在预览后发生变化，请重新预览', 409);
    }
    const record = findRecord(readAcquisitions(instanceId, this.key, before.flows), id);
    if (record.current.parameters.downlinkEnabled === true
      || input.action === 'rollback' && record.previous?.parameters.downlinkEnabled === true) {
      throw new AcquisitionConflictError('已启用设备控制的流程需先完成停控维护，不能直接更新或恢复');
    }
    if (input.action === 'rollback' && getBuiltinTemplate(record.current.templateId)?.revision !== record.previous?.templateRevision) {
      throw new AcquisitionConflictError('上一版来源模板已变化或不可用，不能直接恢复旧流程，请先核对组件和控制能力');
    }
    const template = input.action === 'update' ? renderBuiltinTemplate(record.current.templateId, input.parameters) : undefined;
    if (input.action === 'update' && !template) throw new AcquisitionConflictError('来源模板不可用');
    if (template?.parameterValues?.downlinkEnabled === true) throw new AcquisitionConflictError('本入口用于修改采集配置，不能同时启用设备控制；请单独配置并验证控制流程');
    const plan = prepareAcquisitionUpdate(instanceId, this.key, before.flows, id, template);
    const next = plan.record.current;
    const modelChecked = template ? checkCachedTemplateModelMappings(template.parameterValues, template.parameters ?? [], getModel) : false;
    const prepared = await prepareFlowDeployment(target, { flows: next.nodes, builtin: true, mode: 'replace',
      requirements: next.requirements, expectedRevision: before.rev }, this.fetch);
    const nextIds = new Set(next.nodes.map(n => n.id));
    prepared.dependencyIssues.push(...listenerConflicts(plan.flows.filter(n => !nextIds.has(n.id)), next.nodes));
    prepared.deployable = prepared.dependencyIssues.length === 0;
    const fields = getBuiltinTemplate(next.templateId)?.parameters ?? [];
    const changes = fields.flatMap(field => {
      const oldValue = record.current.parameters[field.key]; const newValue = next.parameters[field.key];
      if (JSON.stringify(oldValue) === JSON.stringify(newValue)) return [];
      const describe = (v: unknown) => typeof v === 'string' ? v : JSON.stringify(v ?? null);
      return [{ field: field.key, label: field.label, before: describe(oldValue), after: describe(newValue) }];
    });
    const preview = { dryRun: true as const, revision: before.rev, action: input.action, deploymentId: id,
      nodeId: record.nodeId, name: record.current.templateName, changedFields: changes,
      replacedNodeCount: plan.replaced, retainedNodeCount: plan.retained, nodeCount: next.nodes.length,
      compat: prepared.compat, dependencyIssues: prepared.dependencyIssues, deployable: prepared.deployable, modelChecked,
      note: prepared.deployable ? `只${input.action === 'rollback' ? '恢复' : '更新'}当前采集流程；保留其他 ${plan.retained} 个节点。更新期间该采集会短暂重连。`
        : prepared.dependencyIssues.join('；') };
    return { preview, before, after: plan.flows, record: plan.record };
  }
  async apply(instanceId: string, target: AdminTarget, id: string,
    input: { action: 'update' | 'rollback'; parameters?: unknown; expectedRevision: unknown },
    getModel?: (product: string, version: string) => ProductModel | undefined,
    onApplied?: (before: FlowNode[], after: FlowNode[]) => void) {
    if (typeof input.expectedRevision !== 'string' || !input.expectedRevision) throw new AcquisitionConflictError('请先预览，再确认更新当前采集');
    const plan = await this.prepare(instanceId, target, id, input, getModel);
    if (!plan.preview.deployable) throw new AcquisitionConflictError(plan.preview.note);
    let writeError: unknown;
    let status = 200;
    try { status = (await setFlowSnapshot(target, { rev: plan.before.rev, flows: plan.after }, 'flows', this.fetch)).status; }
    catch (error) {
      if (error instanceof AdminApiError && error.status === 409) throw error;
      writeError = error;
    }
    // POST may have committed before its response was lost. Read back, never blindly retry or overwrite.
    let confirmed: FlowNode[] | undefined;
    try {
      const actual = await getFlowSnapshot(target, this.fetch);
      const found = findRecord(readAcquisitions(instanceId, this.key, actual.flows), id);
      if (!acquisitionConflict(actual.flows, found)
        && flowFingerprint(found.current.nodes) === flowFingerprint(plan.record.current.nodes)
        && JSON.stringify(found.current.parameters) === JSON.stringify(plan.record.current.parameters)
        && found.updatedAt === plan.record.updatedAt) {
        confirmed = actual.flows;
      } else if (flowFingerprint(actual.flows) === flowFingerprint(plan.before.flows)) {
        throw new AcquisitionConflictError('本次配置未写入，原采集配置保持不变；请重新预览后再试');
      }
    } catch (error) {
      if (error instanceof AcquisitionConflictError && error.message.includes('原采集配置保持不变')) throw error;
    }
    if (confirmed) {
      onApplied?.(plan.before.flows, confirmed);
      return { ...plan.preview, dryRun: false as const, applied: true as const, deployStatus: status,
        responseRecovered: Boolean(writeError), note: `已核对流程配置写入。${plan.preview.note}请继续查看实际采集值。` };
    }
    throw new AcquisitionConflictError('部署结果尚未确认，已停止自动重试或回滚，避免覆盖其他修改。请刷新采集配置并核对实例流程');
  }
}
