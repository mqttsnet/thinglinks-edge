/** Included once by the Manager schema migration; no runtime DDL. */
export const ALERTS_SCHEMA = `
CREATE TABLE system_alert_config (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, config_json TEXT NOT NULL);
CREATE TABLE system_alert_state (
  key TEXT PRIMARY KEY, active INTEGER NOT NULL DEFAULT 0, incident_id TEXT NOT NULL DEFAULT '',
  candidate INTEGER, candidate_since INTEGER, last_seen INTEGER NOT NULL
);
CREATE TABLE system_alert_restart (source TEXT PRIMARY KEY, container_id TEXT NOT NULL DEFAULT '', counter INTEGER NOT NULL, samples_json TEXT NOT NULL, last_seen INTEGER NOT NULL);
CREATE TABLE system_alert_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, incident_id TEXT NOT NULL,
  kind TEXT NOT NULL, source TEXT NOT NULL, phase TEXT NOT NULL, message TEXT NOT NULL,
  occurred_at INTEGER NOT NULL, delivery TEXT NOT NULL, target_json TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '', published_at INTEGER
);
CREATE INDEX idx_system_alert_pending ON system_alert_event(delivery,next_attempt,seq);
CREATE INDEX idx_system_alert_time ON system_alert_event(occurred_at);
CREATE INDEX idx_system_alert_incident ON system_alert_event(incident_id,seq,delivery);
CREATE TABLE system_alert_health (id INTEGER PRIMARY KEY CHECK(id=1), queue_full INTEGER NOT NULL DEFAULT 0);
INSERT INTO system_alert_health(id) VALUES(1);
`;
