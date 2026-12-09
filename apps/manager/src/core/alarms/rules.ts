/**
 * 规则的校验与求值。都是纯函数：状态机在 service.ts，这里只回答「这个值算不算异常」。
 *
 * 求值结果是三态：true 异常、false 正常、null 不知道。
 * 不知道（质量码不是 good、值不是数、变化率缺上一个样本）**既不触发也不恢复**，
 * 只打断正在进行的持续计时 —— 与运维告警同一个原则：测不到不等于正常。
 */
import { fieldServiceCode, RegistryError } from '../edge/registry.ts';
import { ANOMALY_DETECTORS, ANOMALY_SENSITIVITIES, type AnomalyDetector, type AnomalySensitivity } from './anomaly.ts';
import {
  PointAlarmError, RULE_KINDS, RULE_OPERATORS, SEVERITIES,
  type PointRule, type PointRuleInput, type RuleKind, type RuleOperator, type Severity,
} from './types.ts';

const KEYS = ['name', 'enabled', 'instanceId', 'nodeId', 'serviceCode', 'tagId', 'kind', 'operator', 'threshold', 'deadband',
  'ratePerMinute', 'staleSec', 'sensitivity', 'detectors', 'delaySec', 'recoverySec', 'severity'] as const;
const MAX_ABS = 1e15;

function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function finite(value: unknown, label: string, min = -MAX_ABS, max = MAX_ABS): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new PointAlarmError(`${label}必须是 ${min}—${max} 之间的数`);
  return value;
}
function integer(value: unknown, label: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw new PointAlarmError(`${label}必须是 ${min}—${max} 之间的整数`);
  return value as number;
}
function id(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 128) throw new PointAlarmError(`${label}不能为空，且不超过 128 个字符`);
  return value;
}

export function validateRule(input: unknown): PointRuleInput {
  if (!object(input)) throw new PointAlarmError('规则必须是对象');
  const unknownKey = Object.keys(input).find((key) => !(KEYS as readonly string[]).includes(key));
  if (unknownKey) throw new PointAlarmError(`规则包含未知字段：${unknownKey.slice(0, 32)}`);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 64) throw new PointAlarmError('规则名称不能为空，且不超过 64 个字符');
  if (typeof input.enabled !== 'boolean') throw new PointAlarmError('启用状态必须是布尔值');
  if (typeof input.instanceId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(input.instanceId)) throw new PointAlarmError('实例编号格式无效');
  let serviceCode: string;
  try { serviceCode = fieldServiceCode(input.serviceCode ?? ''); } catch (error) {
    throw new PointAlarmError(error instanceof RegistryError ? error.message : '服务编码格式无效');
  }
  if (!(RULE_KINDS as readonly unknown[]).includes(input.kind)) throw new PointAlarmError('规则类型无效');
  if (input.kind !== 'anomaly' && ((input.sensitivity ?? null) !== null || (input.detectors ?? null) !== null)) {
    throw new PointAlarmError('只有异常检测规则使用灵敏度和检测器');
  }
  if (!(SEVERITIES as readonly unknown[]).includes(input.severity)) throw new PointAlarmError('严重级别无效');
  const kind = input.kind as RuleKind;
  const rule: PointRuleInput = {
    name, enabled: input.enabled, instanceId: input.instanceId,
    nodeId: id(input.nodeId, '设备编号'), serviceCode, tagId: id(input.tagId, '点位编号'),
    kind, operator: null, threshold: null, deadband: 0, ratePerMinute: null, staleSec: null, sensitivity: null, detectors: null,
    delaySec: integer(input.delaySec ?? 0, '触发持续时间（秒）', 0, 86_400),
    recoverySec: integer(input.recoverySec ?? 0, '恢复持续时间（秒）', 0, 86_400),
    severity: input.severity as Severity,
  };
  if (kind === 'threshold') {
    if (!(RULE_OPERATORS as readonly unknown[]).includes(input.operator)) throw new PointAlarmError('比较方式无效');
    rule.operator = input.operator as RuleOperator;
    rule.threshold = finite(input.threshold, '阈值');
    rule.deadband = finite(input.deadband ?? 0, '回差', 0);
    if ((rule.operator === '==' || rule.operator === '!=') && rule.deadband !== 0) throw new PointAlarmError('等于 / 不等于比较不使用回差');
  } else if (kind === 'rate') {
    rule.ratePerMinute = finite(input.ratePerMinute, '每分钟变化量上限', 0);
    if (rule.ratePerMinute === 0) throw new PointAlarmError('每分钟变化量上限必须大于 0');
  } else if (kind === 'anomaly') {
    /*
     * 异常检测不吃阈值：它学的是点位自己的正常样子。带了阈值类字段多半是表单切换类型时残留的，
     * 悄悄忽略会让人以为阈值也在生效。
     */
    if ((['operator', 'threshold', 'ratePerMinute', 'staleSec'] as const).some((key) => input[key] !== undefined && input[key] !== null)
      || (input.deadband !== undefined && input.deadband !== 0)) {
      throw new PointAlarmError('异常检测规则不使用阈值、回差、变化率或失联时间');
    }
    const sensitivity = input.sensitivity ?? 'medium';
    if (!(ANOMALY_SENSITIVITIES as readonly unknown[]).includes(sensitivity)) throw new PointAlarmError('灵敏度无效');
    const detectors = input.detectors ?? [...ANOMALY_DETECTORS];
    if (!Array.isArray(detectors) || detectors.length === 0 || detectors.some((d) => !(ANOMALY_DETECTORS as readonly unknown[]).includes(d))
      || new Set(detectors).size !== detectors.length) {
      throw new PointAlarmError('检测器须为 spike / stuck / profile 中不重复的一项或几项');
    }
    rule.sensitivity = sensitivity as AnomalySensitivity;
    rule.detectors = ANOMALY_DETECTORS.filter((d) => (detectors as unknown[]).includes(d)) as AnomalyDetector[];
  } else {
    rule.staleSec = integer(input.staleSec, '失联判定时间（秒）', 5, 7 * 86_400);
    // 失联本身就是「持续多久没值」，再叠一层触发延时只会让人算不清什么时候报
    if (rule.delaySec !== 0) throw new PointAlarmError('失联规则用失联判定时间控制触发，不再设置触发持续时间');
  }
  return rule;
}

/** 规则比较用的数值。布尔按 1 / 0 —— 开关量故障位最常见的写法就是「== 1」 */
export function numeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return null;
}

/**
 * 阈值判定。告警中的规则用「阈值 ∓ 回差」判断是否仍异常：
 * 上限报警要降到 阈值 − 回差 以下才算恢复，下限报警要升到 阈值 + 回差 以上。
 */
export function thresholdBad(rule: Pick<PointRule, 'operator' | 'threshold' | 'deadband'>, value: number, active: boolean): boolean {
  const t = rule.threshold!, d = active ? rule.deadband : 0;
  switch (rule.operator) {
    case '>': return value > t - d;
    case '>=': return value >= t - d;
    case '<': return value < t + d;
    case '<=': return value <= t + d;
    case '==': return value === t;
    case '!=': return value !== t;
    default: return false;
  }
}

/** 两个样本之间每分钟的变化量（绝对值）。时间不前进时无法计算 */
export function ratePerMinute(previous: { value: number; at: number }, value: number, at: number): number | null {
  const minutes = (at - previous.at) / 60_000;
  if (!(minutes > 0)) return null;
  return Math.abs(value - previous.value) / minutes;
}

const OPERATOR_TEXT: Record<RuleOperator, string> = { '>': '高于', '>=': '不低于', '<': '低于', '<=': '不高于', '==': '等于', '!=': '不等于' };

/** 事件里的一句话。界面按结构化字段自己组织文案，这句主要给 Webhook 接收方和审计看 */
const DETECTOR_TEXT: Record<AnomalyDetector, string> = { spike: '突变', stuck: '卡死', profile: '时段偏离' };
const SENSITIVITY_TEXT: Record<AnomalySensitivity, string> = { high: '高灵敏度', medium: '中灵敏度', low: '低灵敏度' };

export function conditionText(rule: Pick<PointRule, 'kind' | 'operator' | 'threshold' | 'ratePerMinute' | 'staleSec'> & Partial<Pick<PointRule, 'sensitivity' | 'detectors'>>): string {
  if (rule.kind === 'threshold') return `${OPERATOR_TEXT[rule.operator!]} ${rule.threshold}`;
  if (rule.kind === 'anomaly') return `异常检测（${(rule.detectors ?? []).map((d) => DETECTOR_TEXT[d]).join('、')}，${SENSITIVITY_TEXT[rule.sensitivity ?? 'medium']}）`;
  if (rule.kind === 'rate') return `每分钟变化超过 ${rule.ratePerMinute}`;
  return `${rule.staleSec} 秒无新值`;
}
