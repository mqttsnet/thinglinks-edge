/**
 * v28 — 点位告警：规则在边缘对点位值求值，断网时现场照样能报警。
 *
 * - point_rule：规则本身。点位按 (实例, 设备, 服务, 点位) 定位，与 field_tag 一致。
 * - point_alarm_state：每条规则一行，只存需要跨重启保留的东西（是否告警中、确认、抑制）。
 *   「持续计时」只放内存 —— Manager 停过就不知道这段时间值是什么样，重启后计时清零，
 *   但已经在告警的仍然在告警：测不到不等于正常。
 * - point_alarm_event：事件流水，同时是 Webhook 的待发送队列（webhook 列）。
 * - alarm_webhook：唯一一个外发地址；密钥用主密钥加密存放，接口只写不读。
 */
export const POINT_ALARM_SCHEMA = `
  CREATE TABLE point_rule (
    id            TEXT PRIMARY KEY CHECK (length(id) = 16),
    name          TEXT NOT NULL,
    enabled       INTEGER NOT NULL DEFAULT 1,
    instance_id   TEXT NOT NULL,
    node_id       TEXT NOT NULL,
    service_code  TEXT NOT NULL DEFAULT '',
    tag_id        TEXT NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('threshold', 'rate', 'stale')),
    operator      TEXT,
    threshold     REAL,
    deadband      REAL NOT NULL DEFAULT 0,
    rate_per_min  REAL,
    stale_sec     INTEGER,
    delay_sec     INTEGER NOT NULL DEFAULT 0,
    recovery_sec  INTEGER NOT NULL DEFAULT 0,
    severity      TEXT NOT NULL CHECK (severity IN ('critical', 'warning', 'info')),
    revision      INTEGER NOT NULL DEFAULT 1,
    created_by    TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    updated_by    TEXT NOT NULL,
    updated_at    INTEGER NOT NULL
  );
  CREATE INDEX idx_point_rule_point ON point_rule(instance_id, node_id, service_code, tag_id);
  CREATE TABLE point_alarm_state (
    rule_id          TEXT PRIMARY KEY REFERENCES point_rule(id) ON DELETE CASCADE,
    active           INTEGER NOT NULL DEFAULT 0,
    incident_id      TEXT NOT NULL DEFAULT '',
    triggered_at     INTEGER,
    acked_at         INTEGER,
    acked_by         TEXT,
    suppressed_until INTEGER,
    suppressed_by    TEXT,
    last_value       TEXT,
    last_at          INTEGER
  );
  CREATE TABLE point_alarm_event (
    seq           INTEGER PRIMARY KEY AUTOINCREMENT,
    id            TEXT NOT NULL UNIQUE,
    incident_id   TEXT NOT NULL,
    rule_id       TEXT NOT NULL,
    rule_name     TEXT NOT NULL,
    instance_id   TEXT NOT NULL,
    node_id       TEXT NOT NULL,
    service_code  TEXT NOT NULL,
    tag_id        TEXT NOT NULL,
    severity      TEXT NOT NULL,
    phase         TEXT NOT NULL,
    message       TEXT NOT NULL,
    value         TEXT,
    actor         TEXT NOT NULL DEFAULT '',
    occurred_at   INTEGER NOT NULL,
    webhook       TEXT NOT NULL DEFAULT 'none' CHECK (webhook IN ('none', 'pending', 'delivered', 'failed')),
    attempts      INTEGER NOT NULL DEFAULT 0,
    next_attempt  INTEGER NOT NULL DEFAULT 0,
    last_error    TEXT NOT NULL DEFAULT '',
    delivered_at  INTEGER
  );
  CREATE INDEX idx_point_alarm_event_pending ON point_alarm_event(webhook, next_attempt, seq);
  CREATE INDEX idx_point_alarm_event_time ON point_alarm_event(occurred_at);
  CREATE INDEX idx_point_alarm_event_instance ON point_alarm_event(instance_id, seq);
  CREATE TABLE alarm_webhook (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    enabled     INTEGER NOT NULL DEFAULT 0,
    url         TEXT NOT NULL DEFAULT '',
    secret_enc  TEXT NOT NULL DEFAULT '',
    revision    INTEGER NOT NULL DEFAULT 0,
    updated_by  TEXT NOT NULL DEFAULT '',
    updated_at  INTEGER
  );
  INSERT INTO alarm_webhook(id) VALUES (1);
`;
