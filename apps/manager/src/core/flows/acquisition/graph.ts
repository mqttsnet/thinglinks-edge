/** A sealed recipe archive travels atomically with its Node-RED tab, not in a second database commit. */
import { createHash, hkdfSync, randomUUID } from 'node:crypto';
import { encryptSecret, decryptSecret } from '../../auth/crypto.ts';
import { appendFlows } from '../merge.ts';
import { TemplateError, type FlowNode, type FlowTemplateWithContent } from '../types.ts';
import type { NodeRequirement } from '../templates/types.ts';

export const ACQUISITION_FIELD = 'tleAcquisition';
const MAX_ARCHIVE_BYTES = 1_048_576;
export class AcquisitionConflictError extends TemplateError {}
export interface AcquisitionSnapshot {
  templateId: string;
  templateRevision: string;
  templateName: string;
  parameters: Record<string, unknown>;
  requirements: NodeRequirement[];
  ids: Record<string, string>;
  nodes: FlowNode[];
}
interface Archive {
  version: 1;
  instanceId: string;
  id: string;
  nodeId: string;
  tabId: string;
  updatedAt: string;
  current: AcquisitionSnapshot;
  previous?: AcquisitionSnapshot;
}
export interface AcquisitionRecord extends Archive { canRollback: boolean }
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const domainKey = (key: Buffer) => Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'thinglinks-edge:acquisition:v1', 32));

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([,v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value);
}
function withoutArchive(nodes: FlowNode[]): FlowNode[] {
  return clone(nodes).map(node => { if (node.type === 'tab') delete node[ACQUISITION_FIELD]; return node; });
}
export function flowFingerprint(nodes: FlowNode[]): string {
  return createHash('sha256').update(canonical(withoutArchive(nodes).sort((a, b) => a.id.localeCompare(b.id)))).digest('hex');
}
function encode(nodes: FlowNode[], archive: Archive, key: Buffer): FlowNode[] {
  const text = JSON.stringify(archive);
  if (Buffer.byteLength(text) > MAX_ARCHIVE_BYTES) throw new TemplateError('采集配置与上一版档案超过 1MB，请拆分采集配置');
  const sealed = encryptSecret(text, domainKey(key));
  return withoutArchive(nodes).map(node => node.id === archive.tabId ? { ...node, [ACQUISITION_FIELD]: sealed } : node);
}
function recipeSnapshot(template: FlowTemplateWithContent, assigned: FlowNode[]): AcquisitionSnapshot {
  const templateId = template.origin === 'builtin' ? template.id : template.derivedFrom?.templateId;
  const revision = template.origin === 'builtin' ? template.revision : template.derivedFrom?.revision;
  if (!templateId || !revision || !template.parameterValues || !template.parameters?.length
    || template.flows.length !== assigned.length || assigned.filter(n => n.type === 'tab').length !== 1) {
    throw new TemplateError('只有保留完整参数、单个采集流程的内置模板可以登记采集配置');
  }
  return { templateId, templateRevision: revision, templateName: template.name,
    parameters: clone(template.parameterValues), requirements: clone(template.requirements ?? []),
    ids: Object.fromEntries(template.flows.map((node, i) => [node.id, assigned[i]!.id])), nodes: withoutArchive(assigned) };
}
export function attachAcquisition(instanceId: string, key: Buffer, template: FlowTemplateWithContent, assigned: FlowNode[]): FlowNode[] {
  const current = recipeSnapshot(template, assigned);
  const tabId = assigned.find(n => n.type === 'tab')!.id;
  const nodeId = current.parameters.nodeId;
  if (typeof nodeId !== 'string' || !nodeId) throw new TemplateError('采集配置缺少设备标识');
  return encode(assigned, { version: 1, instanceId, id: randomUUID(), nodeId, tabId,
    updatedAt: new Date().toISOString(), current }, key);
}
export function readAcquisitions(instanceId: string, key: Buffer, flows: FlowNode[]): AcquisitionRecord[] {
  const records: AcquisitionRecord[] = [];
  for (const tab of flows) {
    if (tab.type !== 'tab' || typeof tab[ACQUISITION_FIELD] !== 'string') continue;
    try {
      if (String(tab[ACQUISITION_FIELD]).length > MAX_ARCHIVE_BYTES * 2) continue;
      const parts = String(tab[ACQUISITION_FIELD]).split('.');
      if (parts.length !== 3 || parts.some(part => Buffer.from(part, 'base64').toString('base64') !== part)) continue;
      const value = JSON.parse(decryptSecret(tab[ACQUISITION_FIELD] as string, domainKey(key))) as Archive;
      if (value.version !== 1 || value.instanceId !== instanceId || value.tabId !== tab.id
        || !value.id || !value.nodeId || !Array.isArray(value.current?.nodes) || !value.current.parameters) continue;
      records.push({ ...value, canRollback: Boolean(value.previous) });
    } catch { /* Unreadable/imported/edited archives cannot authorize an overwrite. */ }
  }
  return records;
}

/** Conservative external-reference check also detects handmade nodes added to the owned tab. */
function referencesOwned(value: unknown, ids: Set<string>): boolean {
  if (typeof value === 'string') return ids.has(value) || value.startsWith('subflow:') && ids.has(value.slice(8));
  if (Array.isArray(value)) return value.some(item => referencesOwned(item, ids));
  if (value && typeof value === 'object') return Object.entries(value).some(([k, v]) =>
    !['id', 'name', 'label', 'info', 'func', 'initialize', 'finalize', 'payload', 'topic', ACQUISITION_FIELD].includes(k)
      && referencesOwned(v, ids));
  return false;
}
export function acquisitionConflict(flows: FlowNode[], archive: AcquisitionRecord): string | null {
  const ids = new Set(archive.current.nodes.map(n => n.id));
  const actual = flows.filter(n => ids.has(n.id));
  if (actual.length !== ids.size) return '采集节点已缺失，不能按旧档案更新；请先在编辑器核对';
  if (flowFingerprint(actual) !== flowFingerprint(archive.current.nodes)) return '当前采集流程已被手工修改，不能覆盖；请先在编辑器核对';
  if (flows.some(n => !ids.has(n.id) && referencesOwned(n, ids))) return '其他流程或新增节点引用了本采集节点，不能单独更新；请先解除共享引用';
  return null;
}
export function prepareAcquisitionUpdate(instanceId: string, key: Buffer, flows: FlowNode[], id: string,
  template?: FlowTemplateWithContent): { flows: FlowNode[]; record: AcquisitionRecord; replaced: number; retained: number } {
  const matches = readAcquisitions(instanceId, key, flows).filter(r => r.id === id);
  if (matches.length !== 1) throw new AcquisitionConflictError('采集档案不存在、重复或无法校验，请刷新并核对当前流程');
  const record = matches[0]!;
  const conflict = acquisitionConflict(flows, record);
  if (conflict) throw new AcquisitionConflictError(conflict);
  const owned = new Set(record.current.nodes.map(n => n.id));
  const remaining = flows.filter(n => !owned.has(n.id));
  let next: AcquisitionSnapshot;
  if (template) {
    const sourceId = template.origin === 'builtin' ? template.id : template.derivedFrom?.templateId;
    const revision = template.origin === 'builtin' ? template.revision : template.derivedFrom?.revision;
    if (sourceId !== record.current.templateId || revision !== record.current.templateRevision) {
      throw new AcquisitionConflictError('来源模板版本已变化，不能在修改设备参数时隐式升级模板');
    }
    if (template.parameterValues?.nodeId !== record.nodeId) throw new TemplateError('更新采集不能更换设备标识，请为新设备新增采集');
    const allocated = new Set(remaining.map(n => n.id));
    const assigned = appendFlows([], template.flows, original => {
      const nextId = record.current.ids[original] ?? randomUUID().replaceAll('-', '');
      if (allocated.has(nextId)) throw new AcquisitionConflictError('采集节点 ID 被其他流程占用');
      return nextId;
    });
    next = recipeSnapshot(template, assigned);
  } else {
    if (!record.previous) throw new TemplateError('当前采集尚无可恢复的上一版');
    next = clone(record.previous);
    const foreignIds = new Set(remaining.map(n => n.id));
    if (next.nodes.some(n => foreignIds.has(n.id))) throw new AcquisitionConflictError('上一版节点 ID 已被其他流程占用，不能恢复');
  }
  const archive: Archive = { version: 1, instanceId, id: record.id, nodeId: record.nodeId,
    tabId: next.nodes.find(n => n.type === 'tab')!.id, updatedAt: new Date().toISOString(), current: next, previous: record.current };
  const replacement = encode(next.nodes, archive, key);
  // Preserve the order and exact objects of all unrelated nodes.
  let inserted = false;
  const result = flows.flatMap(node => {
    if (!owned.has(node.id)) return [node];
    if (inserted) return [];
    inserted = true; return replacement;
  });
  return { flows: result, record: { ...archive, canRollback: true }, replaced: owned.size, retained: remaining.length };
}
