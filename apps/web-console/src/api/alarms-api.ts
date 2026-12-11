import { request } from './client';

export type RuleKind = 'threshold' | 'rate' | 'stale' | 'anomaly';
export type AnomalyDetector = 'spike' | 'stuck' | 'profile';
export type AnomalySensitivity = 'low' | 'medium' | 'high';
/** 学习中 / 模拟量 / 累计量 / 开关或枚举 / 恒定；后两类不做异常检测 */
export type PointClass = 'learning' | 'analog' | 'counter' | 'discrete' | 'constant';
export interface AnomalyStatus {
  pointClass: PointClass;
  learnedSince: string;
  learnedDays: number;
  ready: Record<AnomalyDetector, boolean>;
  /** 当前钟点的正常范围；时段偏离学满后才有 */
  band: { low: number; high: number } | null;
}
export interface AnomalyDetail {
  detector: AnomalyDetector;
  expected: { low: number; high: number } | null;
  score: number | null;
}
export interface PointBaseline extends AnomalyStatus {
  samples: number;
  lastAt: string | null;
  hours: Array<{ hour: number; low: number; high: number } | null>;
}
export type RuleOperator = '>' | '>=' | '<' | '<=' | '==' | '!=';
export type Severity = 'critical' | 'warning' | 'info';
export type AlarmPhase = 'triggered' | 'recovered' | 'acknowledged' | 'suppressed' | 'unsuppressed' | 'cleared';

/** 与 Manager 的 PointRuleInput 一一对应；不适用于该类型的字段由后端置空 */
export interface PointRuleInput {
  name: string;
  enabled: boolean;
  instanceId: string;
  nodeId: string;
  serviceCode: string;
  tagId: string;
  kind: RuleKind;
  operator: RuleOperator | null;
  threshold: number | null;
  deadband: number;
  ratePerMinute: number | null;
  staleSec: number | null;
  /** 只有异常检测规则有，其他类型为 null */
  sensitivity: AnomalySensitivity | null;
  detectors: AnomalyDetector[] | null;
  delaySec: number;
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
export interface PointAlarm {
  ruleId: string;
  ruleName: string;
  instanceId: string;
  nodeId: string;
  serviceCode: string;
  tagId: string;
  kind: RuleKind;
  severity: Severity;
  enabled: boolean;
  status: 'normal' | 'pending' | 'active';
  incidentId: string | null;
  triggeredAt: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  suppressedUntil: string | null;
  lastValue: unknown;
  lastAt: string | null;
  /** 当前用户能否确认 / 抑制（对该实例有 operate 授权） */
  operable: boolean;
  /** 异常检测规则的学习状态；还没收到样本时为 null */
  anomaly?: AnomalyStatus | null;
}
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
  /** 异常检测触发事件的说明：哪种异常、正常范围 */
  anomaly: AnomalyDetail | null;
  webhook: 'none' | 'pending' | 'delivered' | 'failed';
  attempts: number;
  lastError: string;
  deliveredAt: string | null;
}
export interface AlarmCounts { active: number; unacknowledged: number }
export interface WebhookSettings {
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

const qs = (params: Record<string, string | number | undefined>) => {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]);
  return entries.length ? `?${new URLSearchParams(entries).toString()}` : '';
};

export const alarmsApi = {
  list: () => request<{ items: PointAlarm[] } & AlarmCounts>('/api/alarms'),
  summary: () => request<AlarmCounts>('/api/alarms/summary'),
  events: (options: { limit?: number; before?: number | undefined; instanceId?: string | undefined } = {}) =>
    request<{ items: PointAlarmEvent[]; nextCursor: number | null }>(`/api/alarms/events${qs(options)}`),
  acknowledge: (ruleId: string, note: string) => request<PointAlarmEvent>(`/api/alarms/${encodeURIComponent(ruleId)}/ack`, {
    method: 'POST', body: JSON.stringify(note ? { note } : {}),
  }),
  /** minutes 为 0 表示取消抑制 */
  suppress: (ruleId: string, minutes: number) => request<PointAlarmEvent>(`/api/alarms/${encodeURIComponent(ruleId)}/suppress`, {
    method: 'POST', body: JSON.stringify({ minutes }),
  }),
  rules: () => request<{ items: PointRule[] }>('/api/alarms/rules'),
  createRule: (rule: PointRuleInput) => request<PointRule>('/api/alarms/rules', { method: 'POST', body: JSON.stringify(rule) }),
  updateRule: (id: string, rule: PointRuleInput & { revision: number }) =>
    request<PointRule>(`/api/alarms/rules/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(rule) }),
  deleteRule: (id: string) => request<void>(`/api/alarms/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  relearn: (id: string) => request<PointRule>(`/api/alarms/rules/${encodeURIComponent(id)}/relearn`, { method: 'POST', body: '{}' }),
  baseline: (id: string) => request<{ ruleId: string; baseline: PointBaseline | null }>(`/api/alarms/rules/${encodeURIComponent(id)}/baseline`),
  /** 为一台设备的数值点位批量开启异常检测，单次最多 200 个 */
  enableAnomaly: (body: { instanceId: string; nodeId: string; sensitivity: AnomalySensitivity; detectors: AnomalyDetector[]; severity: Severity; tagIds?: string[] }) =>
    request<{ created: PointRule[]; skipped: Array<{ tagId: string; serviceCode: string; reason: string }> }>('/api/alarms/anomaly/enable', { method: 'POST', body: JSON.stringify(body) }),
  webhook: () => request<WebhookSettings>('/api/alarms/webhook'),
  /** secret 省略表示沿用已保存的密钥；接口永远不回传密钥 */
  saveWebhook: (body: { revision: number; enabled: boolean; url: string; secret?: string }) =>
    request<WebhookSettings>('/api/alarms/webhook', { method: 'PUT', body: JSON.stringify(body) }),
  testWebhook: () => request<{ ok: boolean; status?: number; error?: string }>('/api/alarms/webhook/test', { method: 'POST', body: '{}' }),
};
