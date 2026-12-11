import type { FastifyInstance } from 'fastify';
import type { DataPolicyService } from '../../core/system/data-policy/service.ts';
import { DataPolicyError } from '../../core/system/data-policy/types.ts';
import type { HttpContext } from '../context.ts';

/** Authorization and HTTP error mapping only; runtime changes live in the service. */
export function registerDataPolicyRoutes(app: FastifyInstance, ctx: HttpContext, service: DataPolicyService): void {
  const path = `${ctx.config.basePath}/api/system/data-policy`;
  app.get(path, async (req, reply) => {
    if (!ctx.guard(req, reply, { csrf: false, need: 'system:view' })) return;
    reply.header('cache-control', 'no-store');
    return reply.send(await service.get());
  });
  app.put(path, async (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'system:manage' });
    if (!user) return;
    reply.header('cache-control', 'no-store');
    try { return reply.send(await service.save(req.body, user.username)); }
    catch (e) {
      if (e instanceof DataPolicyError) return reply.code(e.statusCode).send({ error: e.message, code: e.code });
      throw e;
    }
  });
}
