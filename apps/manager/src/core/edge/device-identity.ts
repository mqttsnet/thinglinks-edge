/**
 * 设备编码（nodeId）的归属。
 *
 * 本机台账按 (实例, 设备编码) 分开存，实例之间互不干扰；但一出 Manager，设备编码就是**全局**的：
 * 云端按它认设备、按它下发命令、按它更新在线状态。只认「令牌属于哪个实例」而不管
 * 「这个编码归不归这个实例」的话，实例 A 的流程（编辑器里谁都能写代码）就能：
 *   · 以实例 B 设备的编码上报遥测，云端看到的是被伪造的数据；
 *   · 抢先声明 B 设备的命令，云端发给 B 设备的命令（连同参数）落到 A 手里；
 *   · 把 B 设备在云端标成离线。
 *
 * 规则：
 *   · 一个编码第一次被某实例用于上云（上报数据、在线状态、命令声明）时归该实例；
 *   · 之后别的实例再用，只记本地、不上云，并留一条冲突记录给管理员看；
 *   · 同一设备确实要由多个实例采集（文档承诺「不同实例之间也保留多来源判断」）时，
 *     由管理员把编码授权给其他实例；升级时已在多个实例出现过的编码自动全部授权，现有部署不受影响；
 *   · 实例删除时它的归属随之清掉；`_gateway`（网关自身）所有实例共用，不参与归属。
 */
import type { Db } from '../db.ts';

/** Shared by protocol templates and per-device HTTP credential bindings. */
export const DEVICE_ID_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$/;

/** 网关自身的数据，所有实例共用 */
export const SHARED_GATEWAY_NODE = '_gateway';

export type IdentityUse = 'uplink' | 'presence' | 'binding';

export interface IdentityGrant {
  instanceId: string;
  /** auto：第一次使用时自动归属；migration：升级时按已有数据补的；admin：管理员授权 */
  source: 'auto' | 'migration' | 'admin';
  grantedBy: string;
  grantedAt: string;
}

export interface IdentityConflict {
  nodeId: string;
  /** 被拒绝的那个实例 */
  instanceId: string;
  /** 当时已获授权的实例 */
  owners: string[];
  use: IdentityUse;
  count: number;
  firstAt: string;
  lastAt: string;
}

export class DeviceIdentityError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) { super(message); this.name = 'DeviceIdentityError'; this.statusCode = statusCode; }
}

/**
 * v29。升级时把已经出现在台账、命令声明、云端在线状态里的 (编码, 实例) 全部记为已授权 ——
 * 这些组合在升级前就在用，突然断掉某个实例的上云会比这个漏洞本身更伤现场。
 */
export const DEVICE_IDENTITY_SCHEMA = `
CREATE TABLE device_identity (
  node_id     TEXT NOT NULL,
  instance_id TEXT NOT NULL REFERENCES instance(id) ON DELETE CASCADE,
  source      TEXT NOT NULL CHECK (source IN ('auto', 'migration', 'admin')),
  granted_by  TEXT NOT NULL DEFAULT '',
  granted_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (node_id, instance_id)
);
CREATE INDEX idx_device_identity_instance ON device_identity(instance_id);
INSERT OR IGNORE INTO device_identity (node_id, instance_id, source)
  SELECT node_id, instance_id, 'migration' FROM (
    SELECT node_id, instance_id FROM field_device
    UNION SELECT node_id, instance_id FROM cloud_command_binding
    UNION SELECT device_id AS node_id, instance_id FROM cloud_presence
  )
  WHERE node_id <> '${SHARED_GATEWAY_NODE}' AND node_id <> '' AND instance_id IN (SELECT id FROM instance);
`;

/** 冲突记录只在内存里留最近这么多条：它是给管理员排查用的线索，不是审计 */
const MAX_CONFLICTS = 64;
/** 自动归属的总条数上限。正常现场远到不了；到了说明有流程在乱造编码，宁可不上云 */
const MAX_IDENTITIES = 50_000;

export class DeviceIdentities {
  readonly #db: Db;
  readonly #now: () => number;
  readonly #conflicts = new Map<string, IdentityConflict>();
  readonly #maxIdentities: number;

  constructor(db: Db, options: { now?: () => number; maxIdentities?: number } = {}) {
    this.#db = db;
    this.#now = options.now ?? Date.now;
    this.#maxIdentities = options.maxIdentities ?? MAX_IDENTITIES;
  }

  /**
   * 某实例要把这个编码用于上云。没人认领就归它；已归它（或已授权给它）放行；
   * 否则拒绝并记一条冲突。返回 true 才可以继续上云。
   */
  use(instanceId: string, nodeId: string, use: IdentityUse): boolean {
    if (nodeId === SHARED_GATEWAY_NODE) return true;
    if (!instanceId || !nodeId) return false;
    const owners = this.owners(nodeId);
    if (owners.includes(instanceId)) return true;
    if (owners.length === 0) {
      const total = (this.#db.prepare('SELECT COUNT(*) AS n FROM device_identity').get() as { n: number }).n;
      if (total < this.#maxIdentities) {
        const inserted = this.#db.prepare(`INSERT OR IGNORE INTO device_identity (node_id, instance_id, source)
          SELECT ?, ?, 'auto' WHERE EXISTS (SELECT 1 FROM instance WHERE id = ?)`).run(nodeId, instanceId, instanceId);
        if (inserted.changes > 0) return true;
      }
    }
    this.#noteConflict(instanceId, nodeId, owners, use);
    return false;
  }

  owners(nodeId: string): string[] {
    return (this.#db.prepare('SELECT instance_id FROM device_identity WHERE node_id = ? ORDER BY granted_at, instance_id')
      .all(nodeId) as { instance_id: string }[]).map((row) => row.instance_id);
  }

  /** 全部归属，按编码归组。只给管理员看 */
  list(): { nodeId: string; instances: IdentityGrant[] }[] {
    const rows = this.#db.prepare(`SELECT node_id, instance_id, source, granted_by, granted_at FROM device_identity
      ORDER BY node_id, granted_at, instance_id`).all() as
      { node_id: string; instance_id: string; source: IdentityGrant['source']; granted_by: string; granted_at: string }[];
    const grouped = new Map<string, IdentityGrant[]>();
    for (const row of rows) {
      const list = grouped.get(row.node_id) ?? [];
      list.push({ instanceId: row.instance_id, source: row.source, grantedBy: row.granted_by, grantedAt: row.granted_at });
      grouped.set(row.node_id, list);
    }
    return [...grouped].map(([nodeId, instances]) => ({ nodeId, instances }));
  }

  /** 最近被拒绝的使用，最新的在前 */
  conflicts(): IdentityConflict[] {
    return [...this.#conflicts.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  }

  /** 管理员把编码授权给某实例（可以是第一个，也可以是追加的采集来源） */
  grant(nodeId: string, instanceId: string, actor: string): void {
    this.#validate(nodeId, instanceId);
    this.#db.prepare(`INSERT INTO device_identity (node_id, instance_id, source, granted_by) VALUES (?, ?, 'admin', ?)
      ON CONFLICT(node_id, instance_id) DO UPDATE SET source = 'admin', granted_by = excluded.granted_by,
        granted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`).run(nodeId, instanceId, actor);
    this.#conflicts.delete(`${nodeId}\u0000${instanceId}`);
  }

  /** 撤销某实例对编码的授权。撤掉最后一个之后编码重新无主，下一个上云的实例认领 */
  revoke(nodeId: string, instanceId: string): boolean {
    this.#validate(nodeId, instanceId);
    return this.#db.prepare('DELETE FROM device_identity WHERE node_id = ? AND instance_id = ?').run(nodeId, instanceId).changes > 0;
  }

  #validate(nodeId: string, instanceId: string): void {
    if (nodeId === SHARED_GATEWAY_NODE) throw new DeviceIdentityError('_gateway 是网关自身，所有实例共用，不需要授权');
    if (!DEVICE_ID_PATTERN.test(nodeId)) throw new DeviceIdentityError('设备编码格式无效');
    if (!this.#db.prepare('SELECT 1 FROM instance WHERE id = ?').get(instanceId)) throw new DeviceIdentityError('实例不存在', 404);
  }

  #noteConflict(instanceId: string, nodeId: string, owners: string[], use: IdentityUse): void {
    const key = `${nodeId}\u0000${instanceId}`;
    const at = new Date(this.#now()).toISOString();
    const existing = this.#conflicts.get(key);
    if (existing) {
      existing.count += 1; existing.lastAt = at; existing.owners = owners; existing.use = use;
      return;
    }
    if (this.#conflicts.size >= MAX_CONFLICTS) {
      const oldest = [...this.#conflicts.entries()].sort((a, b) => a[1].lastAt.localeCompare(b[1].lastAt))[0];
      if (oldest) this.#conflicts.delete(oldest[0]);
    }
    this.#conflicts.set(key, { nodeId, instanceId, owners, use, count: 1, firstAt: at, lastAt: at });
  }
}
