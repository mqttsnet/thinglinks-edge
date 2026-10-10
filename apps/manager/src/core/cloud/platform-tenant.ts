import type { Db } from '../db.ts';

export type PlatformTenantSource = 'unconfigured' | 'manual' | 'legacy' | 'unresolved';
export interface PlatformTenantSettings {
  tenantId: string | null;
  bound: boolean;
  source: PlatformTenantSource;
}

export class PlatformTenantError extends Error {
  readonly code: 'invalid' | 'unconfigured' | 'unresolved' | 'locked' | 'mismatch';

  constructor(code: PlatformTenantError['code'], message: string) {
    super(message);
    this.name = 'PlatformTenantError';
    this.code = code;
  }
}

/** Keep Java Long identifiers as exact strings throughout validation and transport. */
export function validateTenantId(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value)
    || (value.length === 19 && value > '9223372036854775807')) {
    throw new PlatformTenantError('invalid', '租户 ID 必须是 1 到 9223372036854775807 之间的十进制整数字符串，不能包含空白或前导零');
  }
  return value;
}

export function assertClientTenant(clientId: string, tenantId: string): void {
  if (!/^[^\s@]+@[^\s@]+$/.test(clientId) || clientId.slice(clientId.indexOf('@') + 1) !== tenantId) {
    throw new PlatformTenantError('mismatch', 'clientId 的租户后缀必须与统一配置的租户 ID 一致，请使用平台原样分配的 clientId');
  }
}

interface TenantRow {
  tenant_id: string | null;
  binding_source: Exclude<PlatformTenantSource, 'unconfigured'>;
}

/** Owns the single tenant source. Binding is called inside CloudConfigRepo's save transaction. */
export class PlatformTenantStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  settings(): PlatformTenantSettings {
    const row = this.#db.prepare('SELECT tenant_id, binding_source FROM platform_tenant WHERE id = 1').get() as TenantRow | undefined;
    if (!row) return { tenantId: null, bound: false, source: 'unconfigured' };
    if (row.binding_source === 'unresolved') return { tenantId: null, bound: false, source: 'unresolved' };
    return { tenantId: validateTenantId(row.tenant_id), bound: true, source: row.binding_source };
  }

  requireTenantId(): string {
    const settings = this.settings();
    if (settings.source === 'unresolved') {
      throw new PlatformTenantError('unresolved', '旧云连接无法确认所属租户，已暂停云联动；请先核验原平台归属，不能重新绑定其他租户');
    }
    if (!settings.tenantId) throw new PlatformTenantError('unconfigured', '尚未配置平台租户 ID，请先保存云平台接入配置');
    return settings.tenantId;
  }

  /** A matching tenant may update connection details; ownership itself is immutable. */
  assertCompatible(tenantId: string): void {
    const settings = this.settings();
    if (settings.source === 'unresolved') this.requireTenantId();
    if (settings.tenantId !== null && settings.tenantId !== tenantId) {
      throw new PlatformTenantError('locked', '此 Edge 已固定绑定一个租户，不能切换租户；清除云连接不会解除租户绑定');
    }
  }

  bind(tenantId: string, actor: string): void {
    validateTenantId(tenantId);
    this.assertCompatible(tenantId);
    this.#db.prepare(`INSERT INTO platform_tenant (id, tenant_id, binding_source, bound_by)
      VALUES (1, ?, 'manual', ?) ON CONFLICT(id) DO NOTHING`).run(tenantId, actor);
  }

  /** Complete once before serving requests; never delete or rewrite retained spool data. */
  checkSpoolOwnership(pending: number): void {
    if (!Number.isSafeInteger(pending) || pending < 0) {
      throw new PlatformTenantError('invalid', '无法核验旧缓存的租户归属：缓存条目数无效');
    }
    this.#db.transaction(() => {
      const marker = this.#db.prepare('SELECT checked FROM platform_tenant_bootstrap WHERE id = 1').get() as { checked: number } | undefined;
      if (!marker) throw new PlatformTenantError('unresolved', '缺少租户归属检查状态，已暂停云联动');
      if (marker.checked === 1) return;
      if (pending > 0 && this.settings().source === 'unconfigured') {
        this.#db.prepare(`INSERT INTO platform_tenant (id, tenant_id, binding_source, bound_by)
          VALUES (1, NULL, 'unresolved', 'bootstrap-spool')`).run();
      }
      this.#db.prepare("UPDATE platform_tenant_bootstrap SET checked = 1, checked_at = datetime('now') WHERE id = 1").run();
    })();
  }

  getCloudTenantHeaders(extraHeaders: Record<string, string> = {}): Record<string, string> {
    const tenantId = this.requireTenantId();
    const headers = Object.fromEntries(Object.entries(extraHeaders).filter(([key]) => key.toLowerCase() !== 'tenantid'));
    return { ...headers, TenantId: tenantId };
  }
}
