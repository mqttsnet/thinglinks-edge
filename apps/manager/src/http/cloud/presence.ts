import type { FastifyInstance } from 'fastify';
import type { HttpContext } from '../context.ts';

/** Per-device cloud-edge state evidence; this never changes presence or sends a probe. */
export function registerCloudPresence(api: FastifyInstance, ctx: HttpContext): void {
  api.get(`${ctx.config.basePath}/api/cloud/presence`, async (req, reply) => {
    const { instanceId } = req.query as { instanceId?: string };
    const user = instanceId
      ? ctx.guard(req, reply, { csrf: false, need: 'instance:view', instance: instanceId })
      : ctx.guard(req, reply, { csrf: false, need: 'field:view' });
    if (!user) return;
    if (!ctx.presence || !ctx.cloud) return reply.send({ gatewayId: '', cloudState: 'unconfigured', devices: [] });
    const devices = ctx.presence.diagnostics(instanceId).filter(item =>
      user.role === 'admin' || item.sources.some(source => ctx.canSeeInstance(user, source.instanceId)));
    return reply.header('cache-control', 'no-store').send({
      gatewayId: ctx.cloud.status().deviceIdentification,
      cloudState: ctx.cloud.status().state,
      devices,
    });
  });
}
