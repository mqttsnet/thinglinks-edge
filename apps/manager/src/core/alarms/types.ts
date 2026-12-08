export type RuleKind = 'threshold' | 'rate' | 'stale';
export type RuleOperator = '>' | '>=' | '<' | '<=' | '==' | '!=';
export type Severity = 'critical' | 'warning' | 'info';
export const RULE_KINDS: readonly RuleKind[] = ['threshold', 'rate', 'stale'];
export const RULE_OPERATORS: readonly RuleOperator[] = ['>', '>=', '<', '<=', '==', '!='];
export const SEVERITIES: readonly Severity[] = ['critical', 'warning', 'info'];

/** 管理员提交的规则内容。点位定位与 field_tag 一致：(实例, 设备, 服务, 点位) */
export interface PointRuleInput {
  name: string;
  enabled: boolean;
  instanceId: string;
  nodeId: string;
  serviceCode: string;
  tagId: string;
  kind: RuleKind;
  /** threshold 专用 */
  operator: RuleOperator | null;
  threshold: number | null;
  /** 回差：告警后要回到「阈值 ∓ 回差」之外才算恢复，防止在阈值附近来回跳 */
  deadband: number;
  /** rate 专用：每分钟变化量（绝对值）的上限 */
  ratePerMinute: number | null;
  /** stale 专用：多少秒没有新值算失联 */
  staleSec: number | null;
  /** 条件持续满足多少秒才触发；0 表示立即 */
  delaySec: number;
  /** 条件持续不满足多少秒才恢复；0 表示立即 */
  recoverySec: number;
  severity: Severity;
}

export interface PointRule extends PointRuleInput {
  id: string;
  revision: number;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

export type AlarmPhase = 'triggered' | 'recovered' | 'acknowledged' | 'suppressed' | 'unsuppressed' | 'cleared';
export type WebhookDelivery = 'none' | 'pending' | 'delivered' | 'failed';

export interface PointAlarmEvent {
  id: string;
  seq: number;
  incidentId: string;
  ruleId: string;
  ruleName: string;
  instanceId: string;
  nodeId: string;
  serviceCode: string;
  tagId: string;
  severity: Severity;
  phase: AlarmPhase;
  message: string;
  value: unknown;
  actor: string;
  occurredAt: string;
  webhook: WebhookDelivery;
  attempts: number;
  lastError: string;
  deliveredAt: string | null;
}

/** 一条规则此刻的状态，界面「活动告警」与 MCP 都读它 */
export interface PointAlarmView {
  ruleId: string;
  ruleName: string;
  instanceId: string;
  nodeId: string;
  serviceCode: string;
  tagId: string;
  kind: RuleKind;
  severity: Severity;
  enabled: boolean;
  /** normal | pending（持续计时中）| active */
  status: 'normal' | 'pending' | 'active';
  incidentId: string | null;
  triggeredAt: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  suppressedUntil: string | null;
  lastValue: unknown;
  lastAt: string | null;
}

export interface WebhookView {
  revision: number;
  enabled: boolean;
  url: string;
  secretSet: boolean;
  updatedBy: string;
  updatedAt: string | null;
  pending: number;
  failed: number;
  lastError: string;
  lastDeliveredAt: string | null;
}

export class PointAlarmError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) { super(message); this.name = 'PointAlarmError'; this.statusCode = statusCode; }
}
