import type { FastifyInstance, FastifyRequest } from 'fastify';
import { auditContext } from '../../core/audit/context.ts';
import type { AuditStore } from '../../core/audit/store.ts';
import { requestSecrets } from '../../core/audit/sanitize.ts';
import type { HttpContext } from '../context.ts';

function operation(req: FastifyRequest, base: string) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return null;
  const path = req.url.split('?')[0]!.slice(base.length);
  // Samples, heartbeats, leases and reads are not configuration changes.
  // MCP requests carry a bearer token, not a session; the MCP handler writes its own agent-attributed records.
  if (path.startsWith('/api/edge/') || path === '/api/mcp' || path === '/api/session/activity' || path === '/api/cloud/model/query' || path === '/api/backup/inspect') return null;
  const editor = /^\/red\/([A-Za-z0-9._-]+)\/(.*)$/.exec(path);
  if (editor && (editor[2] === 'api' || editor[2]!.startsWith('api/'))) return null;
  // 编辑器会自动保存个人界面偏好（网格、侧边栏宽度等），不改变实例和流程
  if (editor?.[2] === 'settings/user') return null;
  if (!editor && !path.startsWith('/api/')) return null;
  const params = req.params as Record<string, unknown> | undefined;
  const safe = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9@._/-]{1,128}$/.test(value) ? value : '';
  // 设备编码授权：目标是编码，实例取路径里的实例；路径里带 nodeId 不代表这是节点管理
  const identity = path.startsWith('/api/device-identities/');
  const instanceId = editor?.[1] ?? /^\/api\/instances\/([A-Za-z0-9._-]+)/.exec(path)?.[1] ?? (identity ? safe(params?.instanceId) : '');
  const segment = path.split('/')[2] ?? '';
  const modules: Record<string, string> = { instances: 'instances', users: 'users', nodes: 'nodes', cloud: 'cloud',
    templates: 'flows', settings: 'settings', system: 'settings', audit: 'settings', backup: 'backup', diag: 'diagnostics', agents: 'agents', alarms: 'alarms',
    login: 'security', logout: 'security', me: 'security', setup: 'security', 'change-password': 'security', 'device-identities': 'cloud' };
  const module = editor ? 'editor' : path.includes('/flows') ? 'flows' : modules[segment] ?? 'other';
  const route = req.routeOptions.url ?? '/api/unknown';
  const resource = params?.username ?? params?.id;
  const target = (identity && safe(params?.nodeId)) || instanceId || (typeof resource === 'string' && /^[A-Za-z0-9@._/-]{1,128}$/.test(resource) ? resource : route);
  const editorAction = editor?.[2]?.split('/')[0] ?? '';
  const action = editor ? `editor.${req.method.toLowerCase()}.${editorAction.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)}` : `${req.method} ${route}`;
  return { module, instanceId, path: route, action, target, source: editor ? 'editor' as const : 'console' as const };
}

/** Attribute managed writes without reading or persisting request/response bodies. */
export function registerAuditHooks(app: FastifyInstance, ctx: HttpContext, store: AuditStore): void {
  const operations = new WeakMap<FastifyRequest, string>();
  app.addHook('onRequest', (req, reply, done) => {
    const selected = operation(req, ctx.config.basePath);
    if (!selected) { done(); return; }
    // The cookie plugin has booted before requests arrive, but its onRequest hook
    // may run later. Use the identical parser so encoded cookies cannot bypass audit.
    const cookies = req.cookies ?? app.parseCookie(req.headers.cookie ?? '');
    const user = ctx.currentUser({ cookies });
    let operationId = '';
    try {
      // Anonymous login attempts already have domain audits. Do not double their volume.
      if (user) {
        operationId = store.begin({ ...selected, actor: user.username, ip: req.ip, method: req.method });
        operations.set(req, operationId);
        const abandoned = () => {
          if (reply.raw.writableFinished) return;
          try { store.finish(operationId, 'unknown', null); } catch { /* The durable start still proves an unconfirmed result. */ }
        };
        reply.raw.once('close', abandoned);
      }
    } catch {
      reply.code(503).send({ error: '审计存储暂不可用，本次管理操作未执行' }); return;
    }
    auditContext.run({ operationId, source: selected.source, ip: req.ip, instanceId: selected.instanceId,
      secrets: Object.values(cookies).filter((value): value is string => typeof value === 'string') }, done);
  });
  app.addHook('preHandler', async req => {
    const context = auditContext.getStore();
    if (context) context.secrets = [...(context.secrets ?? []), ...requestSecrets(req.body)];
    const id = operations.get(req);
    if (id && req.routeOptions.url?.endsWith('/instances/:id/flows') && req.body && typeof req.body === 'object' && (req.body as { dryRun?: unknown }).dryRun === true) store.describe(id, 'flow-preview');
  });
  app.addHook('onResponse', async (req, reply) => {
    const id = operations.get(req); if (!id) return;
    const status = reply.statusCode;
    try { store.finish(id, status >= 400 ? 'fail' : status >= 300 ? 'unknown' : status === 202 ? 'accepted' : 'ok', status); }
    catch { app.log.error('审计操作结果写入失败，已保留开始记录，不能确认最终状态'); }
  });
}
