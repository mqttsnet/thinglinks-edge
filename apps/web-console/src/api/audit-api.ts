import { request } from './client';
export interface AuditFilter { actor?: string; module?: string; instanceId?: string; state?: string; action?: string; source?: string; from?: string; to?: string }
export interface AuditItem {
  id: string; operationId: string; actor: string; module: string; action: string; target: string;
  instanceId: string; source: string; ip: string; state: string; at: string;
  finishedAt: string | null; httpStatus: number | null; detail: string;
}
export interface AuditPage { items: AuditItem[]; nextCursor: string | null }
export interface AuditDetail extends AuditItem { nextEventId: number | null; method: string; path: string; events: Array<{ id: number; actor: string; action: string; target: string; result: string; at: string; detail: string }> }
export interface AuditPolicy { revision: number; enabled: boolean; retentionDays: number; maxRows: number; updatedAt: string; updatedBy: string }
export const auditApi = {
  recent: () => request<AuditPage>('/api/audit?limit=5'),
  list(filter: AuditFilter, cursor?: string) {
    const query = new URLSearchParams(Object.entries(filter).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''));
    query.set('limit', '50'); if (cursor) query.set('cursor', cursor);
    return request<AuditPage>(`/api/audit?${query}`);
  },
  detail: (id: string, after?: number) => request<AuditDetail>(`/api/audit/${encodeURIComponent(id)}${after === undefined ? '' : `?after=${after}`}`),
  export: (filter: AuditFilter) => request<string>('/api/audit/export', { method: 'POST', body: JSON.stringify(filter) }),
  status: () => request<{ lastRunAt: string | null; removed: number; error: string }>('/api/audit/status'),
  policy: () => request<AuditPolicy>('/api/audit/policy'),
  savePolicy: (policy: AuditPolicy, confirmPrune: boolean) => request<AuditPolicy>('/api/audit/policy', { method: 'PUT', body: JSON.stringify({ ...policy, confirmPrune }) }),
};
