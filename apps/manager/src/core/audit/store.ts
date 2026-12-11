import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import { writeAudit } from './write.ts';
import { auditDetail, auditText } from './sanitize.ts';
import { AUDIT_MODULES, AuditError, moduleOf, type AuditDetail, type AuditFilter, type AuditItem, type AuditPolicy, type AuditState } from './types.ts';
import { AUDIT_SOURCES, type AuditSource } from './context.ts';

interface Row {
  id: string; request_id: string; actor: string; module: string; action: string; target: string;
  instance_id: string; source: AuditSource; ip: string; state: AuditState; ts: string;
  finished_at: string | null; http_status: number | null; detail: string; page_key: string;
}
const iso = (value: string) => value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
const item = (row: Row): AuditItem => ({ id: row.id, operationId: row.request_id, actor: auditText(row.actor),
  module: row.module === 'other' ? moduleOf(row.action) : row.module, action: auditText(row.action), target: auditText(row.target),
  instanceId: row.instance_id, source: row.source, ip: row.ip, state: row.state, at: iso(row.ts),
  finishedAt: row.finished_at ? iso(row.finished_at) : null, httpStatus: row.http_status, detail: auditDetail(row.detail) });

export class AuditStore {
  private readonly unconfirmed = new Set<string>();
  private maintenanceState: { lastRunAt: string | null; removed: number; error: string } = { lastRunAt: null, removed: 0, error: '' };
  maintenance() { return { ...this.maintenanceState }; }
  private readonly db: Db;
  private readonly bootId: string;
  constructor(db: Db, bootId: string) { this.db = db; this.bootId = bootId; }

  begin(input: { actor: string; module: string; action: string; target: string; instanceId: string; source: AuditSource; ip: string; method: string; path: string }): string {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO audit_operation(request_id,actor,module,action,target,instance_id,source,ip,method,path,state,boot_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,'running',?)`).run(id, auditText(input.actor, [], 128), input.module, input.action,
      auditText(input.target, [], 256), auditText(input.instanceId, [], 128), input.source, auditText(input.ip, [], 128),
      input.method, auditText(input.path, [], 256), this.bootId);
    return id;
  }
  describe(id: string, action: string): void {
    this.db.prepare("UPDATE audit_operation SET action=? WHERE request_id=? AND state='running'").run(action, id);
  }
  finish(id: string, state: Exclude<AuditState, 'running'>, status: number | null): void {
    try {
      this.db.prepare("UPDATE audit_operation SET state=?,http_status=?,finished_at=datetime('now') WHERE request_id=? AND state='running'")
        .run(state, status, id);
      this.unconfirmed.delete(id);
    } catch (error) { this.unconfirmed.add(id); throw error; }
  }

  private select(): string {
    return `SELECT 'operation-'||request_id id,request_id,actor,module,action,target,instance_id,source,ip,
      CASE WHEN state='running' AND (boot_id<>? OR request_id IN (SELECT value FROM json_each(?))) THEN 'unknown' ELSE state END state,
      ts,finished_at,http_status,'' detail,'o'||printf('%020d',id) page_key FROM audit_operation
      UNION ALL SELECT 'event-'||a.id,a.request_id,a.actor,a.module,a.action,a.target,a.instance_id,a.source,a.ip,
      CASE WHEN a.result IN ('ok','success','succeeded','completed') THEN 'ok'
        WHEN a.result IN ('fail','failed','rejected','timeout') THEN 'fail'
        WHEN a.result IN ('accepted','queued','leased') THEN 'accepted' ELSE 'unknown' END,
      a.ts,a.ts,NULL,a.detail,'e'||printf('%020d',a.id) FROM audit a
      WHERE a.request_id='' OR NOT EXISTS(SELECT 1 FROM audit_operation o WHERE o.request_id=a.request_id)`;
  }
  list(filter: AuditFilter, omitRequestId?: string) {
    const limit = filter.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AuditError('每页条数须为1至100');
    const where: string[] = []; const args: (string | number)[] = [this.bootId, JSON.stringify([...this.unconfirmed])];
    for (const [key, column] of [['actor', 'actor'], ['module', 'module'], ['instanceId', 'instance_id'], ['state', 'state'], ['action', 'action'], ['source', 'source']] as const) {
      const value = filter[key];
      if (value === undefined || value === '') continue;
      if (typeof value !== 'string' || value.length > 128) throw new AuditError('筛选值过长或格式不正确');
      if (key === 'module' && !(AUDIT_MODULES as readonly string[]).includes(value)) throw new AuditError('模块无效');
      if (key === 'state' && !['running', 'ok', 'fail', 'unknown', 'accepted'].includes(value)) throw new AuditError('结果无效');
      if (key === 'source' && !(AUDIT_SOURCES as readonly string[]).includes(value)) throw new AuditError('来源无效');
      where.push(`${column}=?`); args.push(value);
    }
    if (omitRequestId) { where.push('request_id<>?'); args.push(omitRequestId); }
    const dates: number[] = [];
    for (const key of ['from', 'to'] as const) {
      const value = filter[key];
      if (!value) { dates.push(key === 'from' ? -Infinity : Infinity); continue; }
      const timestamp = Date.parse(value);
      if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(timestamp)) throw new AuditError('时间须为有效ISO日期');
      dates.push(timestamp); where.push(`ts ${key === 'from' ? '>=' : '<='} datetime(?)`); args.push(new Date(timestamp).toISOString());
    }
    if (dates[0]! > dates[1]!) throw new AuditError('开始时间不能晚于结束时间');
    if (filter.cursor) {
      try {
        if (filter.cursor.length > 256) throw Error();
        const decoded: unknown = JSON.parse(Buffer.from(filter.cursor, 'base64url').toString());
        if (!Array.isArray(decoded) || decoded.length !== 2 || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(decoded[0]) || !/^[oe]\d{20}$/.test(decoded[1])) throw Error();
        where.push('(ts<? OR (ts=? AND page_key<?))'); args.push(decoded[0], decoded[0], decoded[1]);
      } catch { throw new AuditError('分页游标无效，请重新查询'); }
    }
    const rows = this.db.prepare(`WITH records AS (${this.select()}) SELECT * FROM records ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ts DESC,page_key DESC LIMIT ?`)
      .all(...args, limit + 1) as Row[];
    const items = rows.slice(0, limit); const last = items.at(-1);
    return { items: items.map(item), nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.ts, last.page_key])).toString('base64url') : null };
  }

  detail(id: string, afterEvent = 0): AuditDetail | null {
    if (!Number.isSafeInteger(afterEvent) || afterEvent < 0) throw new AuditError('业务记录游标无效');
    if (!/^operation-[a-f0-9-]{36}$|^event-[1-9][0-9]{0,18}$/.test(id)) throw new AuditError('审计记录标识无效');
    const row = this.db.prepare(`WITH records AS (${this.select()}) SELECT * FROM records WHERE id=?`).get(this.bootId, JSON.stringify([...this.unconfirmed]), id) as Row | undefined;
    if (!row) return null;
    const events = row.request_id
      ? this.db.prepare('SELECT id,actor,action,target,result,detail,ts FROM audit WHERE request_id=? AND id>? ORDER BY id LIMIT 201').all(row.request_id, afterEvent)
      : this.db.prepare('SELECT id,actor,action,target,result,detail,ts FROM audit WHERE id=? AND id>?').all(Number(id.slice(6)), afterEvent);
    const operation = id.startsWith('operation-') ? this.db.prepare('SELECT method,path FROM audit_operation WHERE request_id=?').get(row.request_id) as { method: string; path: string } : undefined;
    return { ...item(row), method: operation?.method ?? '', path: operation?.path ?? '', nextEventId: events.length > 200 ? (events[199] as { id: number }).id : null, events: (events.slice(0, 200) as Array<{ id: number; actor: string; action: string; target: string; result: string; detail: string; ts: string }>).map(event => ({
      id: event.id, actor: auditText(event.actor), action: auditText(event.action), target: auditText(event.target), result: event.result,
      at: iso(event.ts), detail: auditDetail(event.detail),
    })) };
  }

  policy(): AuditPolicy {
    const row = this.db.prepare('SELECT * FROM audit_policy WHERE id=1').get() as { revision: number; enabled: number; retention_days: number; max_rows: number; updated_at: string; updated_by: string };
    return { revision: row.revision, enabled: row.enabled === 1, retentionDays: row.retention_days, maxRows: row.max_rows, updatedAt: row.updated_at, updatedBy: row.updated_by };
  }
  savePolicy(input: unknown, actor: string): AuditPolicy {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AuditError('审计保留策略格式无效');
    const b = input as Record<string, unknown>;
    if (Object.keys(b).some(key => !['revision', 'enabled', 'retentionDays', 'maxRows', 'confirmPrune', 'updatedAt', 'updatedBy'].includes(key))) throw new AuditError('包含未知字段');
    if (typeof b.enabled !== 'boolean' || !Number.isSafeInteger(b.revision) || !Number.isInteger(b.retentionDays) || Number(b.retentionDays) < 7 || Number(b.retentionDays) > 3650 || !Number.isInteger(b.maxRows) || Number(b.maxRows) < 1000 || Number(b.maxRows) > 1000000) throw new AuditError('保留天数须为7至3650，记录上限须为1000至1000000');
    return this.db.transaction(() => {
      const before = this.policy();
      if (before.revision !== b.revision) throw new AuditError('策略已被其他管理员修改，请刷新后重新确认', 409);
      if (b.enabled && (!before.enabled || Number(b.retentionDays) < before.retentionDays || Number(b.maxRows) < before.maxRows) && b.confirmPrune !== true) throw new AuditError('请确认自动清理过期或超量记录，清理后无法在页面恢复', 409);
      this.db.prepare('UPDATE audit_policy SET revision=revision+1,enabled=?,retention_days=?,max_rows=?,updated_at=?,updated_by=? WHERE id=1')
        .run(b.enabled ? 1 : 0, b.retentionDays, b.maxRows, new Date().toISOString(), actor);
      const after = this.policy();writeAudit(this.db, { actor, action: 'audit-policy-save', target: 'audit', result: 'ok', detail: JSON.stringify({ before, after }) });
      return after;
    }).immediate();
  }
  /** Bounded cleanup; disabled until an administrator explicitly opts in. Never VACUUM online. */
  prune(): number {
    const policy = this.policy(); if (!policy.enabled) return 0;
    this.maintenanceState.lastRunAt = new Date().toISOString();
    try {
    const removed = this.db.transaction(() => {
      const candidates = this.db.prepare(`WITH records AS (SELECT id,request_id,state,ts,page_key FROM (${this.select()})) SELECT id,request_id FROM records
        WHERE state<>'running' AND (ts<datetime('now',?) OR id IN (
          SELECT id FROM records ORDER BY ts DESC,page_key DESC LIMIT -1 OFFSET CASE WHEN (SELECT COUNT(*) FROM records)>? THEN ? ELSE ? END))
        ORDER BY ts,page_key LIMIT 1000`).all(this.bootId, JSON.stringify([...this.unconfirmed]), `-${policy.retentionDays} days`, policy.maxRows, policy.maxRows - 1, policy.maxRows) as { id: string; request_id: string }[];
      for (const candidate of candidates) {
        if (candidate.id.startsWith('operation-')) {
          this.db.prepare('DELETE FROM audit WHERE request_id=?').run(candidate.request_id);
          this.db.prepare('DELETE FROM audit_operation WHERE request_id=?').run(candidate.request_id);
        } else this.db.prepare('DELETE FROM audit WHERE id=?').run(Number(candidate.id.slice(6)));
      }
      if (candidates.length) writeAudit(this.db, { actor: 'system', action: 'audit-retention', target: 'audit', result: 'ok', source: 'system', detail: JSON.stringify({ removed: candidates.length, policyRevision: policy.revision }) });
      return candidates.length;
    }).immediate();
    this.maintenanceState = { lastRunAt: new Date().toISOString(), removed, error: '' };
    return removed;
    } catch (error) { this.maintenanceState.error = '审计自动清理失败，原记录已保留，请检查存储状态'; throw error; }
  }
}
