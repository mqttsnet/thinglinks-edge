import type { FastifyInstance, FastifyReply } from 'fastify';
import type { HttpContext } from '../context.ts';
import { recordAudit } from '../../core/db.ts';
import { AGENT_SCOPES, AgentTokenError, type AgentTokenStore } from '../../core/agent/tokens.ts';

/** 当前存在的实例 id。签发时校验用，避免把拼错或已删的 id 存进令牌 */
export function existingInstances(ctx: Pick<HttpContext, 'db'>): Set<string> {
  return new Set((ctx.db.prepare('SELECT id FROM instance').all() as Array<{ id: string }>).map((r) => r.id));
}

/**
 * Agent 要连的完整地址。EXTERNAL_URL 本身已含挂载前缀（basePath 就是从它的路径派生的），
 * 所以只取它的 origin 再拼 basePath，子路径部署下前缀才不会出现两次。
 */
export function mcpEndpoint(config: { externalUrl: string; basePath: string }): string {
  return `${new URL(config.externalUrl).origin}${config.basePath}/api/mcp`;
}

/**
 * Agent 令牌管理面。只有管理员（agent:manage）能看能改。
 * 列表从不返回摘要；明文令牌只出现在签发那一次响应里。
 */
export function registerAgentTokens(api: FastifyInstance, ctx: HttpContext, tokens: AgentTokenStore): void {
  const base = `${ctx.config.basePath}/api/agents`;
  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof AgentTokenError) return reply.code(error.statusCode).send({ error: error.message });
    throw error;
  };

  api.get(`${base}/tokens`, (req, reply) => {
    if (!ctx.guard(req, reply, { csrf: false, need: 'agent:manage' })) return;
    return reply.send({
      items: tokens.list(),
      scopes: AGENT_SCOPES,
      // 以 EXTERNAL_URL 为准：Agent 从反代外面连进来，看到的和浏览器一样
      endpoint: mcpEndpoint(ctx.config),
    });
  });

  api.post(`${base}/tokens`, (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'agent:manage' });
    if (!user) return;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply.code(400).send({ error: '请求体须为对象' });
    const allowed = ['name', 'scopes', 'instanceIds', 'ratePerMinute', 'expiresAt'];
    if (Object.keys(body).some((key) => !allowed.includes(key))) return reply.code(400).send({ error: '包含不支持的字段' });
    try {
      const { token, record } = tokens.issue(body as Record<string, unknown>, user.username, existingInstances(ctx));
      recordAudit(ctx.db, {
        actor: user.username, action: 'agent-token-create', target: record.name, result: 'ok',
        detail: JSON.stringify({ id: record.id, scopes: record.scopes, instanceIds: record.instanceIds, ratePerMinute: record.ratePerMinute, expiresAt: record.expiresAt }),
      });
      reply.header('cache-control', 'no-store');
      return reply.code(201).send({ token, record });
    } catch (error) { return fail(reply, error); }
  });

  api.delete(`${base}/tokens/:id`, (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'agent:manage' });
    if (!user) return;
    const { id } = req.params as { id: string };
    if (!/^[0-9a-f]{16}$/.test(id)) return reply.code(404).send({ error: '令牌不存在' });
    try {
      const before = tokens.get(id);
      const record = tokens.revoke(id, user.username);
      if (before && !before.revokedAt) {
        recordAudit(ctx.db, { actor: user.username, action: 'agent-token-revoke', target: record.name, result: 'ok', detail: JSON.stringify({ id }) });
      }
      return reply.send(record);
    } catch (error) { return fail(reply, error); }
  });
}
