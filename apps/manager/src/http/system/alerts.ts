import type { FastifyInstance, FastifyReply } from 'fastify';
import type { HttpContext } from '../context.ts';
import type { AlertsService } from '../../core/system/alerts/service.ts';
import { AlertError } from '../../core/system/alerts/types.ts';

export function registerSystemAlerts(api: FastifyInstance, ctx: HttpContext, service: AlertsService): void {
  const path = `${ctx.config.basePath}/api/system/alerts`;
  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof AlertError) return reply.code(error.statusCode).send({ error: error.message });
    throw error;
  };
  // Global resource events include instance identities; system:view alone must not expose those to unassigned users.
  api.get(`${path}/config`, (request, reply) => {
    if (!ctx.guard(request, reply, { csrf: false, need: 'system:manage' })) return;
    return reply.send(service.config());
  });
  api.put(`${path}/config`, async (request, reply) => {
    const user = ctx.guard(request, reply, { csrf: true, need: 'system:manage' });
    if (!user) return;
    try { return reply.send(await service.save(request.body, user.username)); }
    catch (error) { return fail(reply, error); }
  });
  api.get(`${path}/events`, (request, reply) => {
    if (!ctx.guard(request, reply, { csrf: false, need: 'system:manage' })) return;
    const query = request.query as Record<string, unknown>;
    if (Object.keys(query).some(key => !['limit', 'before'].includes(key)) || Object.values(query).some(value => typeof value !== 'string' || !/^\d+$/.test(value))) return reply.code(400).send({ error: '事件分页参数不正确' });
    try { return reply.send(service.events(query.limit === undefined ? 100 : Number(query.limit), query.before === undefined ? undefined : Number(query.before))); }
    catch (error) { return fail(reply, error); }
  });
  api.post(`${path}/test`, (request, reply) => {
    const user = ctx.guard(request, reply, { csrf: true, need: 'system:manage' });
    if (!user) return;
    if (request.body !== undefined && (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length)) return reply.code(400).send({ error: '测试事件无需设备参数，不允许指定额外发送目标' });
    try {
      const event = service.createTest(user.username);
      void service.tick();
      return reply.code(202).send(event);
    } catch (error) { return fail(reply, error); }
  });
}
