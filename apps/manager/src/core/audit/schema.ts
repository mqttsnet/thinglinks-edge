/** Additive migration: legacy rows stay readable and retain their original IDs. */
export const AUDIT_SCHEMA = `
ALTER TABLE audit ADD COLUMN request_id TEXT NOT NULL DEFAULT '';
ALTER TABLE audit ADD COLUMN source TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE audit ADD COLUMN ip TEXT NOT NULL DEFAULT '';
ALTER TABLE audit ADD COLUMN instance_id TEXT NOT NULL DEFAULT '';
ALTER TABLE audit ADD COLUMN module TEXT NOT NULL DEFAULT 'other';
UPDATE audit SET module=CASE
 WHEN action LIKE '%login%' OR action LIKE '%password%' OR action LIKE '%totp%' OR action LIKE '%setup%' THEN 'security'
 WHEN action LIKE '%user%' OR action LIKE '%grant%' OR action='revoke-instance' OR action='set-role' THEN 'users'
 WHEN action LIKE 'editor.%' THEN 'editor'
 WHEN action LIKE '%command%' THEN 'commands'
 WHEN action LIKE '%cloud%' THEN 'cloud'
 WHEN action LIKE '%template%' OR action LIKE '%flow%' THEN 'flows'
 WHEN action LIKE '%node%' OR action LIKE '%source%' THEN 'nodes'
 WHEN action LIKE '%instance%' OR action LIKE '%credential%' OR action LIKE '%image%' THEN 'instances'
 WHEN action LIKE '%backup%' OR action LIKE '%restore%' THEN 'backup'
 WHEN action LIKE '%diag%' OR action LIKE '%probe%' OR action LIKE '%preflight%' THEN 'diagnostics'
 WHEN action LIKE '%settings%' OR action LIKE '%policy%' OR action LIKE '%alert%' OR action LIKE '%audit%' THEN 'settings'
 ELSE 'other' END;
UPDATE audit SET instance_id=target WHERE module='instances' AND EXISTS(SELECT 1 FROM instance WHERE instance.id=audit.target);
CREATE INDEX idx_audit_request ON audit(request_id,id);
CREATE INDEX idx_audit_actor ON audit(actor,id);
CREATE INDEX idx_audit_module ON audit(module,id);
CREATE TABLE audit_operation (
 id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE,
 actor TEXT NOT NULL, module TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL,
 instance_id TEXT NOT NULL, source TEXT NOT NULL, ip TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL,
 state TEXT NOT NULL, http_status INTEGER, boot_id TEXT NOT NULL,
 ts TEXT NOT NULL DEFAULT (datetime('now')), finished_at TEXT
);
CREATE INDEX idx_audit_operation_ts ON audit_operation(ts,id);
CREATE INDEX idx_audit_operation_actor ON audit_operation(actor,id);
CREATE INDEX idx_audit_operation_module ON audit_operation(module,id);
CREATE TABLE audit_policy (
 id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL DEFAULT 0,
 enabled INTEGER NOT NULL DEFAULT 0, retention_days INTEGER NOT NULL DEFAULT 180,
 max_rows INTEGER NOT NULL DEFAULT 100000, updated_at TEXT NOT NULL DEFAULT '', updated_by TEXT NOT NULL DEFAULT ''
);
INSERT INTO audit_policy(id) VALUES(1);
`;
