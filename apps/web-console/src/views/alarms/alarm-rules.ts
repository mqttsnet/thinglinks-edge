/**
 * 告警页的纯逻辑：表单默认值、提交前检查、条件文案参数、列表排序、展示状态。
 * 后端仍会完整校验；这里只是让常见错误不必往返一次服务器。
 */
import type { PointAlarm, PointRule, PointRuleInput, RuleKind, RuleOperator, Severity } from '../../api/alarms-api';

export interface RuleForm {
  name: string;
  enabled: boolean;
  instanceId: string;
  nodeId: string;
  serviceCode: string;
  tagId: string;
  kind: RuleKind;
  operator: RuleOperator;
  threshold: number | null;
  deadband: number | null;
  ratePerMinute: number | null;
  staleSec: number | null;
  delaySec: number | null;
  recoverySec: number | null;
  severity: Severity;
}
export type RuleProblem = 'name' | 'point' | 'threshold' | 'deadband' | 'rate' | 'stale' | 'delay';

export const OPERATORS: readonly RuleOperator[] = ['>', '>=', '<', '<=', '==', '!='];
export const KINDS: readonly RuleKind[] = ['threshold', 'rate', 'stale'];
export const SEVERITIES: readonly Severity[] = ['critical', 'warning', 'info'];
export const SUPPRESS_MINUTES = [30, 60, 240, 480, 1440] as const;

export function emptyRule(instanceId = ''): RuleForm {
  return {
    name: '', enabled: true, instanceId, nodeId: '', serviceCode: '', tagId: '', kind: 'threshold', operator: '>',
    threshold: null, deadband: 0, ratePerMinute: null, staleSec: 300, delaySec: 10, recoverySec: 10, severity: 'warning',
  };
}

export function formOf(rule: PointRule): RuleForm {
  return {
    name: rule.name, enabled: rule.enabled, instanceId: rule.instanceId, nodeId: rule.nodeId, serviceCode: rule.serviceCode, tagId: rule.tagId,
    kind: rule.kind, operator: rule.operator ?? '>', threshold: rule.threshold, deadband: rule.deadband, ratePerMinute: rule.ratePerMinute,
    staleSec: rule.staleSec ?? 300, delaySec: rule.delaySec, recoverySec: rule.recoverySec, severity: rule.severity,
  };
}

const finite = (value: number | null): value is number => typeof value === 'number' && Number.isFinite(value);
const wholeSeconds = (value: number | null) => finite(value) && Number.isInteger(value) && value >= 0 && value <= 86_400;

export function ruleProblem(form: RuleForm): RuleProblem | null {
  if (!form.name.trim() || form.name.trim().length > 64) return 'name';
  if (!form.instanceId || !form.nodeId || !form.tagId) return 'point';
  if (form.kind !== 'stale' && !wholeSeconds(form.delaySec)) return 'delay';
  if (!wholeSeconds(form.recoverySec)) return 'delay';
  if (form.kind === 'threshold') {
    if (!finite(form.threshold)) return 'threshold';
    if (form.operator !== '==' && form.operator !== '!=' && (!finite(form.deadband) || form.deadband < 0)) return 'deadband';
  }
  if (form.kind === 'rate' && (!finite(form.ratePerMinute) || form.ratePerMinute <= 0)) return 'rate';
  if (form.kind === 'stale' && (!finite(form.staleSec) || !Number.isInteger(form.staleSec) || form.staleSec < 5 || form.staleSec > 604_800)) return 'stale';
  return null;
}

/** 提交给后端的形状：不属于该类型的字段清空，等于 / 不等于不带回差，失联不带触发延时 */
export function toInput(form: RuleForm): PointRuleInput {
  const threshold = form.kind === 'threshold';
  const equality = form.operator === '==' || form.operator === '!=';
  return {
    name: form.name.trim(), enabled: form.enabled, instanceId: form.instanceId, nodeId: form.nodeId, serviceCode: form.serviceCode, tagId: form.tagId,
    kind: form.kind,
    operator: threshold ? form.operator : null,
    threshold: threshold ? form.threshold : null,
    deadband: threshold && !equality ? form.deadband ?? 0 : 0,
    ratePerMinute: form.kind === 'rate' ? form.ratePerMinute : null,
    staleSec: form.kind === 'stale' ? form.staleSec : null,
    delaySec: form.kind === 'stale' ? 0 : form.delaySec ?? 0,
    recoverySec: form.recoverySec ?? 0,
    severity: form.severity,
  };
}

/** 页面上一条告警此刻的样子；比后端的 status 多出「已确认」「已抑制」「已停用」 */
export type AlarmDisplay = 'active' | 'acknowledged' | 'pending' | 'suppressed' | 'normal' | 'disabled';
export function alarmDisplay(alarm: Pick<PointAlarm, 'status' | 'enabled' | 'acknowledgedAt' | 'suppressedUntil'>): AlarmDisplay {
  if (!alarm.enabled) return 'disabled';
  if (alarm.suppressedUntil) return 'suppressed';
  if (alarm.status === 'active') return alarm.acknowledgedAt ? 'acknowledged' : 'active';
  return alarm.status;
}

const DISPLAY_ORDER: Record<AlarmDisplay, number> = { active: 0, acknowledged: 1, suppressed: 2, pending: 3, normal: 4, disabled: 5 };
const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
/** 未确认的告警最前，其次严重级别高的、触发早的 */
export function sortAlarms<T extends Pick<PointAlarm, 'status' | 'enabled' | 'acknowledgedAt' | 'suppressedUntil' | 'severity' | 'triggeredAt' | 'ruleName'>>(items: T[]): T[] {
  return [...items].sort((a, b) => DISPLAY_ORDER[alarmDisplay(a)] - DISPLAY_ORDER[alarmDisplay(b)]
    || SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
    || (a.triggeredAt ?? '').localeCompare(b.triggeredAt ?? '')
    || a.ruleName.localeCompare(b.ruleName));
}

/** 签名密钥：浏览器本地生成 32 字节随机数，base64url 编码 */
export function generateSecret(random: (bytes: Uint8Array) => Uint8Array = (bytes) => crypto.getRandomValues(bytes)): string {
  const bytes = random(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `whsec_${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

/** 点位定位串：设备 / 服务 / 点位；默认服务不写出来 */
export function pointPath(item: Pick<PointAlarm, 'nodeId' | 'serviceCode' | 'tagId'>): string {
  return [item.nodeId, item.serviceCode && item.serviceCode !== 'default' ? item.serviceCode : '', item.tagId].filter(Boolean).join(' / ');
}
