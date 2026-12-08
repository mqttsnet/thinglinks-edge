import { request } from './client';

export type RuleKind = 'threshold' | 'rate' | 'stale';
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
  webhook: () => request<WebhookSettings>('/api/alarms/webhook'),
  /** secret 省略表示沿用已保存的密钥；接口永远不回传密钥 */
  saveWebhook: (body: { revision: number; enabled: boolean; url: string; secret?: string }) =>
    request<WebhookSettings>('/api/alarms/webhook', { method: 'PUT', body: JSON.stringify(body) }),
  testWebhook: () => request<{ ok: boolean; status?: number; error?: string }>('/api/alarms/webhook/test', { method: 'POST', body: '{}' }),
};
