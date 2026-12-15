// Match JavaScript's whitespace validation when backfilling an old registered client ID.
const whitespaceCodes = [9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196,
  8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279];
const noWhitespace = whitespaceCodes.map(code => `instr(client_id, char(${code})) = 0`).join('\n    AND ');

/** A separate singleton preserves tenant ownership when Cloud credentials are cleared. */
export const PLATFORM_TENANT_SCHEMA = `
CREATE TABLE platform_tenant (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tenant_id TEXT,
  binding_source TEXT NOT NULL CHECK (binding_source IN ('manual', 'legacy', 'unresolved')),
  bound_at TEXT NOT NULL DEFAULT (datetime('now')),
  bound_by TEXT NOT NULL DEFAULT '',
  CHECK (
    (binding_source = 'unresolved' AND tenant_id IS NULL)
    OR (
      binding_source IN ('manual', 'legacy') AND tenant_id IS NOT NULL
      AND instr(tenant_id, char(0)) = 0
      AND tenant_id GLOB '[1-9]*' AND tenant_id NOT GLOB '*[^0-9]*'
      AND length(tenant_id) BETWEEN 1 AND 19
      AND (length(tenant_id) < 19 OR tenant_id <= '9223372036854775807')
    )
  )
);

-- Preserve existing ownership, including when the old Cloud connection was disabled.
-- An unresolvable legacy record reserves the singleton instead of allowing a new tenant
-- to inherit old device identities, pending commands or offline data.
WITH legacy AS (
  SELECT client_id, updated_at, updated_by,
    substr(client_id, instr(client_id, '@') + 1) AS tenant
  FROM cloud_config WHERE id = 1
), checked AS (
  SELECT *, (
    instr(client_id, '@') > 1
    AND length(client_id) - length(replace(client_id, '@', '')) = 1
    AND instr(client_id, char(0)) = 0
    AND ${noWhitespace}
    AND tenant GLOB '[1-9]*' AND tenant NOT GLOB '*[^0-9]*'
    AND length(tenant) BETWEEN 1 AND 19
    AND (length(tenant) < 19 OR tenant <= '9223372036854775807')
  ) AS valid FROM legacy
)
INSERT INTO platform_tenant (id, tenant_id, binding_source, bound_at, bound_by)
SELECT 1, CASE WHEN valid THEN tenant ELSE NULL END,
  CASE WHEN valid THEN 'legacy' ELSE 'unresolved' END, updated_at, updated_by
FROM checked;

-- A removed Cloud config is not proof of a fresh installation. Preserve unknown
-- ownership if an older deployment still has Cloud-specific history. Every successful
-- Cloud save or clear was audited, and audit retention did not exist before v25.
-- Instances, field data and command declarations are written through local Manager
-- routes with or without Cloud, so they say nothing about a tenant.
INSERT INTO platform_tenant (id, tenant_id, binding_source, bound_by)
SELECT 1, NULL, 'unresolved', 'migration-v26'
WHERE NOT EXISTS (SELECT 1 FROM platform_tenant)
  AND (
    EXISTS (SELECT 1 FROM cloud_command_gateway)
    OR EXISTS (SELECT 1 FROM cloud_command)
    OR EXISTS (SELECT 1 FROM cloud_presence)
    OR EXISTS (SELECT 1 FROM cloud_outage)
    OR EXISTS (SELECT 1 FROM system_alert_event WHERE delivery IN ('pending', 'published'))
    OR EXISTS (SELECT 1 FROM system_alert_config WHERE
      CASE WHEN json_valid(config_json) THEN json_extract(config_json, '$.cloud.enabled') ELSE 0 END = 1)
    OR EXISTS (SELECT 1 FROM audit WHERE action IN ('cloud-config', 'cloud-reconnect') AND result = 'ok')
  );

-- Spool data lives outside SQLite. Its one-time startup check must finish before
-- API traffic can bind a tenant; later pre-binding collection belongs to this deployment.
-- Before v26, ingest spooled every batch while Cloud was unconfigured. An upgraded
-- deployment with local state and no Cloud history therefore already owns its backlog;
-- only a database without such state leaves an unexplained spool to the startup check.
CREATE TABLE platform_tenant_bootstrap (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  checked INTEGER NOT NULL DEFAULT 0 CHECK (checked IN (0, 1)),
  checked_at TEXT
);
WITH local_only AS (
  SELECT NOT EXISTS (SELECT 1 FROM platform_tenant) AND (
    EXISTS (SELECT 1 FROM instance)
    OR EXISTS (SELECT 1 FROM field_device)
    OR EXISTS (SELECT 1 FROM field_tag)
    OR EXISTS (SELECT 1 FROM field_value_history)
  ) AS owned
)
INSERT INTO platform_tenant_bootstrap (id, checked, checked_at)
SELECT 1, owned, CASE WHEN owned THEN datetime('now') END FROM local_only;
`;
