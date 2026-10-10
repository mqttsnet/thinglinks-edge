import type { Db } from '../db.ts';
import { auditContext, type AuditSource } from './context.ts';
import { auditDetail, auditText } from './sanitize.ts';
import { moduleOf, type AuditModule } from './types.ts';
export interface AuditEntry {
  actor: string; action: string; target?: string; detail?: string; result: string;
  source?: AuditSource; instanceId?: string; operationId?: string; module?: AuditModule;
}
/** Existing domain transactions retain ownership of their audit commit. */
export function writeAudit(db: Db, entry: AuditEntry): void {
  const context = auditContext.getStore();
  const secrets = context?.secrets ?? [];
  db.prepare(`INSERT INTO audit(actor,action,target,detail,result,request_id,source,ip,instance_id,module)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    auditText(entry.actor, secrets, 128), auditText(entry.action, secrets, 128), auditText(entry.target ?? '', secrets, 256),
    auditDetail(entry.detail ?? '', secrets), auditText(entry.result, [], 64), entry.operationId ?? context?.operationId ?? '',
    entry.source ?? context?.source ?? (entry.actor === 'system' ? 'system' : 'console'), context?.ip ?? '',
    entry.instanceId ?? context?.instanceId ?? '', entry.module ?? moduleOf(entry.action),
  );
}
