/** Appended to the main database migration; never installs deployment defaults. */
export const DATA_POLICY_SCHEMA = `
CREATE TABLE IF NOT EXISTS system_data_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL CHECK (revision > 0),
  config_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
`;
