import { AsyncLocalStorage } from 'node:async_hooks';
export type AuditSource = 'console' | 'editor' | 'cloud' | 'system' | 'legacy';
export interface AuditContext {
  operationId: string;
  source: AuditSource;
  ip: string;
  instanceId: string;
  secrets?: string[];
}
/** Carries only audit attribution; never grants authorization or extends a session. */
export const auditContext = new AsyncLocalStorage<AuditContext>();
