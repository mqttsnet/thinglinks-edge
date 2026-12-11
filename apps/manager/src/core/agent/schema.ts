/**
 * v27 — Agent 令牌：给 MCP 等机器客户端用的只读凭据。
 *
 * 只存 HMAC 摘要，不存明文、也不存可逆密文：令牌只在签发时显示一次，丢了就重签。
 * 同名约束只针对未吊销的令牌：吊销后的记录留作审计对照，名字可以给新令牌复用。
 */
export const AGENT_SCHEMA = `
  CREATE TABLE agent_token (
    id              TEXT PRIMARY KEY CHECK (length(id) = 16),
    name            TEXT NOT NULL,
    secret_hash     TEXT NOT NULL,
    scopes          TEXT NOT NULL,
    instance_ids    TEXT NOT NULL,
    rate_per_minute INTEGER NOT NULL DEFAULT 60 CHECK (rate_per_minute BETWEEN 1 AND 600),
    created_by      TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    expires_at      TEXT,
    last_used_at    TEXT,
    revoked_at      TEXT,
    revoked_by      TEXT
  );
  CREATE UNIQUE INDEX idx_agent_token_active_name ON agent_token(name) WHERE revoked_at IS NULL;
`;
