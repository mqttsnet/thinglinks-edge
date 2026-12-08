/**
 * Agent 令牌：签发、校验、吊销，以及“这次请求到底能看哪些实例”。
 *
 * 令牌不是独立身份，而是**签发人权限的一个子集**：
 *   生效实例 = 令牌里勾选的实例 ∩ 签发人此刻能看的实例 ∩ 仍然存在的实例
 * 签发人被停用、被降权、被撤销实例授权，令牌随之收缩或失效，不需要另外记得去吊销。
 *
 * 令牌格式 `tle_<16 位 hex id>_<43 位 base64url 随机串>`：id 用来定位记录，
 * 随机串只比对 HMAC 摘要（定长、恒定时间比较）。摘要密钥由主密钥派生，库文件单独泄露也没法离线验证猜测。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db.ts';
import { can, type Role } from '../auth/authz.ts';
import type { UserRepo } from '../auth/user-repo.ts';

export const AGENT_SCOPES = ['field:read', 'health:read', 'alerts:read'] as const;
export type AgentScope = typeof AGENT_SCOPES[number];

export const AGENT_RATE_DEFAULT = 60;

/** 从实例凭据密钥按用途派生摘要密钥：同一主密钥，不同用途的密钥互不通用 */
export function agentTokenKey(instanceKey: Buffer): Buffer {
  return createHmac('sha256', instanceKey).update('thinglinks-edge:agent-token').digest();
}
const MAX_INSTANCES = 200;
const TOKEN_PATTERN = /^tle_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;
/** 名字给人看，也会进审计的 actor（`agent:<name>`），所以限制字符集与长度 */
const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u;
/** last_used_at 是给人看的“最近使用”，不必每次请求都写盘 */
const TOUCH_INTERVAL_MS = 60_000;

export interface AgentTokenRecord {
  id: string;
  name: string;
  scopes: AgentScope[];
  instanceIds: string[];
  ratePerMinute: number;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
}

/** 来自请求体，逐项校验；类型宽松是有意的 */
export interface IssueInput {
  name?: unknown;
  scopes?: unknown;
  instanceIds?: unknown;
  ratePerMinute?: unknown;
  expiresAt?: unknown;
}

export class AgentTokenError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'AgentTokenError';
    this.statusCode = statusCode;
  }
}

export type AuthenticateResult =
  | { ok: true; record: AgentTokenRecord }
  | { ok: false; reason: 'malformed' | 'unknown' }
  | { ok: false; reason: 'revoked' | 'expired'; record: AgentTokenRecord };

/** 请求时算出的实际可用范围 */
export interface AgentAccess {
  token: AgentTokenRecord;
  instances: ReadonlySet<string>;
  scopes: ReadonlySet<AgentScope>;
}

type Row = Record<string, unknown>;

function toRecord(r: Row): AgentTokenRecord {
  return {
    id: String(r['id']),
    name: String(r['name']),
    scopes: JSON.parse(String(r['scopes'])) as AgentScope[],
    instanceIds: JSON.parse(String(r['instance_ids'])) as string[],
    ratePerMinute: Number(r['rate_per_minute']),
    createdBy: String(r['created_by']),
    createdAt: String(r['created_at']),
    expiresAt: r['expires_at'] === null ? null : String(r['expires_at']),
    lastUsedAt: r['last_used_at'] === null ? null : String(r['last_used_at']),
    revokedAt: r['revoked_at'] === null ? null : String(r['revoked_at']),
    revokedBy: r['revoked_by'] === null ? null : String(r['revoked_by']),
  };
}

export class AgentTokenStore {
  readonly #db: Db;
  readonly #key: Buffer;
  readonly #now: () => Date;
  readonly #touched = new Map<string, number>();

  constructor(db: Db, key: Buffer, now: () => Date = () => new Date()) {
    this.#db = db;
    this.#key = key;
    this.#now = now;
  }

  #digest(secret: string): Buffer {
    return createHmac('sha256', this.#key).update(secret).digest();
  }

  list(): AgentTokenRecord[] {
    return (this.#db.prepare('SELECT * FROM agent_token ORDER BY revoked_at IS NOT NULL, created_at DESC, id').all() as Row[]).map(toRecord);
  }

  get(id: string): AgentTokenRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM agent_token WHERE id=?').get(id) as Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  /**
   * 签发。`knownInstances` 由调用方给出当前存在的实例，避免把拼错的 id 存进去。
   * 返回的 `token` 只有这一次能拿到。
   */
  issue(input: IssueInput, actor: string, knownInstances: ReadonlySet<string>): { token: string; record: AgentTokenRecord } {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!NAME_PATTERN.test(name)) throw new AgentTokenError('名称须为 1–64 个字符，只能包含文字、数字、空格、点、下划线和连字符');
    if (!Array.isArray(input.scopes) || input.scopes.length === 0) throw new AgentTokenError('至少选择一项读取范围');
    const scopes = [...new Set(input.scopes)];
    if (scopes.some((s) => !(AGENT_SCOPES as readonly unknown[]).includes(s))) throw new AgentTokenError('读取范围无效');
    if (!Array.isArray(input.instanceIds) || input.instanceIds.length === 0) throw new AgentTokenError('至少选择一台实例');
    const instanceIds = [...new Set(input.instanceIds)];
    if (instanceIds.length > MAX_INSTANCES) throw new AgentTokenError(`一个令牌最多覆盖 ${MAX_INSTANCES} 台实例`);
    if (instanceIds.some((id) => typeof id !== 'string' || !knownInstances.has(id))) throw new AgentTokenError('包含不存在的实例');
    const rate = input.ratePerMinute === undefined ? AGENT_RATE_DEFAULT : input.ratePerMinute;
    if (!Number.isInteger(rate) || (rate as number) < 1 || (rate as number) > 600) throw new AgentTokenError('每分钟请求上限须为 1–600 的整数');
    let expiresAt: string | null = null;
    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      const at = typeof input.expiresAt === 'string' ? Date.parse(input.expiresAt) : Number.NaN;
      if (!Number.isFinite(at) || at <= this.#now().getTime()) throw new AgentTokenError('到期时间须为将来的有效时间');
      expiresAt = new Date(at).toISOString();
    }
    if (this.#db.prepare('SELECT 1 FROM agent_token WHERE name=? AND revoked_at IS NULL').get(name)) {
      throw new AgentTokenError('已有同名的有效令牌', 409);
    }
    const id = randomBytes(8).toString('hex');
    const secret = randomBytes(32).toString('base64url');
    const createdAt = this.#now().toISOString();
    this.#db.prepare(`INSERT INTO agent_token(id,name,secret_hash,scopes,instance_ids,rate_per_minute,created_by,created_at,expires_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id, name, this.#digest(secret).toString('hex'), JSON.stringify(scopes),
      JSON.stringify(instanceIds), rate, actor, createdAt, expiresAt);
    return { token: `tle_${id}_${secret}`, record: this.get(id)! };
  }

  revoke(id: string, actor: string): AgentTokenRecord {
    const record = this.get(id);
    if (!record) throw new AgentTokenError('令牌不存在', 404);
    if (record.revokedAt) return record;
    this.#db.prepare('UPDATE agent_token SET revoked_at=?, revoked_by=? WHERE id=? AND revoked_at IS NULL')
      .run(this.#now().toISOString(), actor, id);
    this.#touched.delete(id);
    return this.get(id)!;
  }

  /** 只看令牌本身：格式、存在、摘要、吊销、到期。签发人的权限由 `resolveAccess` 再收一道 */
  authenticate(presented: string): AuthenticateResult {
    const match = TOKEN_PATTERN.exec(presented);
    if (!match) return { ok: false, reason: 'malformed' };
    const row = this.#db.prepare('SELECT * FROM agent_token WHERE id=?').get(match[1]) as Row | undefined;
    // 未知 id 也算一次摘要，免得响应时间透露 id 是否存在
    const expected = row ? Buffer.from(String(row['secret_hash']), 'hex') : Buffer.alloc(32);
    const matches = timingSafeEqual(this.#digest(match[2]!), expected.length === 32 ? expected : Buffer.alloc(32));
    if (!row || !matches) return { ok: false, reason: 'unknown' };
    const record = toRecord(row);
    if (record.revokedAt) return { ok: false, reason: 'revoked', record };
    if (record.expiresAt && Date.parse(record.expiresAt) <= this.#now().getTime()) return { ok: false, reason: 'expired', record };
    return { ok: true, record };
  }

  /** 记录最近使用时间；同一令牌一分钟内最多写一次 */
  touch(id: string): void {
    const now = this.#now().getTime();
    const last = this.#touched.get(id);
    if (last !== undefined && now - last < TOUCH_INTERVAL_MS) return;
    this.#touched.set(id, now);
    this.#db.prepare('UPDATE agent_token SET last_used_at=? WHERE id=?').run(new Date(now).toISOString(), id);
  }
}

/**
 * 令牌 ∩ 签发人当前权限 ∩ 现存实例。签发人不存在或已停用时返回 undefined（整枚令牌失效）。
 * 运维告警是全站信息，HTTP 侧只给有 system:manage 的人看，这里保持同一条线。
 */
export function resolveAccess(
  token: AgentTokenRecord,
  users: Pick<UserRepo, 'get' | 'grantFor'>,
  existingInstances: ReadonlySet<string>,
): AgentAccess | undefined {
  const creator = users.get(token.createdBy);
  if (!creator || creator.disabled) return undefined;
  const role = creator.role as Role;
  const instances = new Set(token.instanceIds.filter((id) =>
    existingInstances.has(id) && (role === 'admin' || users.grantFor(creator.username, id) !== undefined)));
  const scopes = new Set(token.scopes.filter((scope) => {
    if (scope === 'alerts:read') return can(role, 'system:manage');
    if (scope === 'health:read') return can(role, 'instance:view');
    return can(role, 'field:view');
  }));
  return { token, instances, scopes };
}

/** 每令牌每分钟固定窗口限速。只在内存里：重启清零可以接受，它防的是失控的循环调用，不是攻击者 */
export class AgentRateLimiter {
  readonly #windows = new Map<string, { start: number; count: number }>();
  readonly #now: () => number;
  constructor(now: () => number = Date.now) { this.#now = now; }

  /** 允许返回 0；超限返回还需等待的秒数 */
  take(id: string, perMinute: number): number {
    const now = this.#now();
    const window = this.#windows.get(id);
    if (!window || now - window.start >= 60_000) {
      if (this.#windows.size > 10_000) this.#windows.clear();
      this.#windows.set(id, { start: now, count: 1 });
      return 0;
    }
    if (window.count >= perMinute) return Math.max(1, Math.ceil((window.start + 60_000 - now) / 1000));
    window.count++;
    return 0;
  }
}
