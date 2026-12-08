import { AsyncLocalStorage } from 'node:async_hooks';
/** `agent` is a machine client authenticated by an agent token (MCP), never a browser session. */
export const AUDIT_SOURCES = ['console', 'editor', 'cloud', 'system', 'legacy', 'agent'] as const;
export type AuditSource = typeof AUDIT_SOURCES[number];
export interface AuditContext {
  operationId: string;
  source: AuditSource;
  ip: string;
  instanceId: string;
  secrets?: string[];
}
/** Carries only audit attribution; never grants authorization or extends a session. */
export const auditContext = new AsyncLocalStorage<AuditContext>();
