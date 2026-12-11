import type { FastifyInstance } from 'fastify';
import { AuditError, type AuditFilter } from '../../core/audit/types.ts';
import { auditContext } from '../../core/audit/context.ts';
import { auditCsv } from '../../core/audit/export.ts';
import type { AuditStore } from '../../core/audit/store.ts';
import { writeAudit } from '../../core/audit/write.ts';
import type { HttpContext } from '../context.ts';
const keys = new Set(['limit', 'cursor', 'actor', 'module', 'instanceId', 'state', 'action', 'source', 'from', 'to']);
function filterOf(value: unknown): AuditFilter {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AuditError('筛选参数格式无效');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !keys.has(key))) throw new AuditError('包含未知筛选参数');
  if (Object.entries(input).some(([key, item]) => key !== 'limit' && typeof item !== 'string')) throw new AuditError('筛选参数须为字符串');
  if (input.limit !== undefined && (typeof input.limit !== 'string' && typeof input.limit !== 'number' || !/^\d+$/.test(String(input.limit)))) throw new AuditError('分页条数无效');
  return { ...input, ...(input.limit === undefined ? {} : { limit: Number(input.limit) }) } as AuditFilter;
}
export function registerAudit(api: FastifyInstance, ctx: HttpContext, store: AuditStore): void {
  const root = `${ctx.config.basePath}/api/audit`;
  const fail = (reply: any, error: unknown) => {
    if (error instanceof AuditError) return reply.code(error.statusCode).send({ error: error.message });
    return reply.code(503).send({ error: '审计存储读取失败，请稍后重试' });
  };
  api.get(root, async (req, reply) => {
    if (!ctx.guard(req, reply, { csrf: false, need: 'system:manage' })) return;
    reply.header('cache-control', 'no-store');
    try { return store.list(filterOf(req.query)); } catch (error) { return fail(reply, error); }
  });
  api.get(`${root}/policy`, async (req, reply) => {
    if (!ctx.guard(req, reply, { csrf: false, need: 'system:manage' })) return;
    reply.header('cache-control', 'no-store'); return store.policy();
  });
  api.get(`${root}/status`, async (req, reply) => {
    if (!ctx.guard(req, reply, { csrf: false, need: 'system:manage' })) return;
    reply.header('cache-control', 'no-store');return store.maintenance();
  });
  api.put(`${root}/policy`, async (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'system:manage' }); if (!user) return;
    reply.header('cache-control', 'no-store');
    try { return store.savePolicy(req.body, user.username); } catch (error) { return fail(reply, error); }
  });
  api.get(`${root}/:id`, async (req, reply) => {
    if (!ctx.guard(req, reply, { csrf: false, need: 'system:manage' })) return;
    reply.header('cache-control', 'no-store');
    try {
      const query = req.query as Record<string, unknown>;
      if (Object.keys(query).some(key => key !== 'after') || (query.after !== undefined && (typeof query.after !== 'string' || !/^\d+$/.test(query.after)))) throw new AuditError('业务记录分页参数无效');
      const detail = store.detail((req.params as { id: string }).id, Number(query.after ?? 0)); return detail ?? reply.code(404).send({ error: '记录不存在或已按保留策略清理' }); }
    catch (error) { return fail(reply, error); }
  });
  api.post(`${root}/export`, async (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'system:manage' }); if (!user) return;
    try {
      const filter = filterOf(req.body ?? {}); delete filter.cursor; const omit = auditContext.getStore()?.operationId; let page = store.list({ ...filter, limit: 100 }, omit);
      const items = [...page.items];
      while (page.nextCursor && items.length < 2000) { page = store.list({ ...filter, limit: 100, cursor: page.nextCursor }, omit); items.push(...page.items); }
      if (page.nextCursor) return reply.code(409).send({ error: '筛选结果超过2000条，请缩小时间范围后导出' });
      let detailBytes = 0;
      for (const item of items) {
        if (!item.id.startsWith('operation-')) { detailBytes += Buffer.byteLength(item.detail); continue; }
        let detail = store.detail(item.id);
        const evidence: unknown[] = [];
        while (detail) {
          for (const event of detail.events) {
            const entry = { action: event.action, result: event.result, detail: event.detail };
            detailBytes += Buffer.byteLength(JSON.stringify(entry));
            if (detailBytes > 8 * 1024 * 1024) throw new AuditError('关联详情超过8MiB，请缩小时间范围后导出', 409);
            evidence.push(entry);
          }
          if (detail.nextEventId === null) break;
          await new Promise<void>(resolve => setImmediate(resolve));
          detail = store.detail(item.id, detail.nextEventId);
        }
        item.detail = JSON.stringify(evidence);
        if (detailBytes > 8 * 1024 * 1024) throw new AuditError('关联详情超过8MiB，请缩小时间范围后导出', 409);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      if (detailBytes > 8 * 1024 * 1024) throw new AuditError('导出详情超过8MiB，请缩小时间范围后导出', 409);
      writeAudit(ctx.db, { actor: user.username, action: 'audit-export', target: 'audit', result: 'ok', detail: JSON.stringify({ count: items.length, filter }) });
      return reply.header('cache-control', 'no-store').header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', 'attachment; filename="edge-audit.csv"').send(auditCsv(items));
    } catch (error) { return fail(reply, error); }
  });
}
