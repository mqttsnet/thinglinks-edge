import type { AuditSource } from './context.ts';
export const AUDIT_MODULES = ['instances', 'editor', 'flows', 'nodes', 'cloud', 'commands', 'security', 'users', 'settings', 'backup', 'diagnostics', 'agents', 'alarms', 'other'] as const;
export type AuditModule = typeof AUDIT_MODULES[number];
export type AuditState = 'running' | 'ok' | 'fail' | 'unknown' | 'accepted';
export interface AuditFilter {
  limit?: number; cursor?: string; actor?: string; module?: string; instanceId?: string;
  state?: string; action?: string; source?: string; from?: string; to?: string;
}
export interface AuditItem {
  id: string; operationId: string; actor: string; module: string; action: string; target: string;
  instanceId: string; source: AuditSource; ip: string; state: AuditState;
  at: string; finishedAt: string | null; httpStatus: number | null; detail: string;
}
export interface AuditDomainEvent { id: number; actor: string; action: string; target: string; result: string; at: string; detail: string }
export interface AuditDetail extends AuditItem { method: string; path: string; events: AuditDomainEvent[]; nextEventId: number | null }
export interface AuditPolicy { revision: number; enabled: boolean; retentionDays: number; maxRows: number; updatedAt: string; updatedBy: string }
export class AuditError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) { super(message); this.statusCode = statusCode; }
}
export function moduleOf(action: string): AuditModule {
  // Agent token management and MCP calls first: their names would otherwise match `token`-free generic rules below.
  if (/^mcp\.|^agent-token/.test(action)) return 'agents';
  // Point alarm rules, operator acknowledgements and the alarm webhook; ops alert settings stay under settings.
  if (/^point-(rule|alarm)-|^alarm-webhook-/.test(action)) return 'alarms';
  // Device-code ownership decides who may speak for a device on the cloud; the route contains `nodeId`, not node management.
  if (/device-identit/.test(action)) return 'cloud';
  if (/login|logout|password|totp|setup/.test(action)) return 'security';
  if (/user|grant|revoke-instance|set-role/.test(action)) return 'users';
  if (/^editor\./.test(action)) return 'editor';
  if (/command/.test(action)) return 'commands';
  if (/cloud/.test(action)) return 'cloud';
  if (/template|flow/.test(action)) return 'flows';
  if (/node|source/.test(action)) return 'nodes';
  if (/instance|credential|image|rebuild/.test(action)) return 'instances';
  if (/backup|restore/.test(action)) return 'backup';
  if (/diagnostic|diag|probe|preflight/.test(action)) return 'diagnostics';
  if (/settings|policy|alert|audit/.test(action)) return 'settings';
  return 'other';
}
