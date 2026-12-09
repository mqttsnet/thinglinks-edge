import type { FastifyInstance } from 'fastify';
import type { HttpContext } from '../context.ts';
import { recordAudit } from '../../core/db.ts';
import { AcquisitionService } from '../../core/flows/acquisition/service.ts';
import { AcquisitionConflictError } from '../../core/flows/acquisition/graph.ts';
import { AdminApiError } from '../../core/flows/admin-client.ts';
import { TemplateError } from '../../core/flows/types.ts';
import { targetFor, failTemplate } from './flows-target.ts';
import { retireDeployedObservers } from './presence-retirement.ts';

export function registerAcquisitions(api: FastifyInstance, ctx: HttpContext): void {
  const base = `${ctx.config.basePath}/api/instances/:id/acquisitions`;
  const service = () => new AcquisitionService(ctx.repo.key);
  for (const detail of [false, true]) api.get(detail ? `${base}/:aid` : base, async (req, reply) => {
    const { id, aid } = req.params as { id: string; aid?: string };
    if (!ctx.guard(req, reply, { csrf: false, need: 'instance:view', instance: id })) return;
    reply.header('cache-control', 'no-store');
    const target = targetFor(ctx, id);
    if ('error' in target) return reply.code(target.code).send({ error: target.error });
    try {
      return reply.send(detail ? { acquisition: await service().detail(id, target, aid!) }
        : { acquisitions: await service().list(id, target, (req.query as { nodeId?: string }).nodeId) });
    } catch (error) {
      if (error instanceof AcquisitionConflictError) return reply.code(409).send({ error: error.message });
      return failTemplate(reply, error);
    }
  });
  api.post(`${base}/:aid`, async (req, reply) => {
    const { id, aid } = req.params as { id: string; aid: string };
    const user = ctx.guard(req, reply, { csrf: true, need: 'instance:operate', instance: id });
    if (!user) return;
    try {
      return await ctx.operationGate.run(id, 'flow-write', async () => {
        const b = (req.body ?? {}) as Record<string, unknown>;
        if (b.action !== 'update' && b.action !== 'rollback') return reply.code(400).send({ error: '操作须为 update 或 rollback' });
        const target = targetFor(ctx, id);
        if ('error' in target) return reply.code(target.code).send({ error: target.error });
        const input = { action: b.action, parameters: b.parameters, expectedRevision: b.expectedRevision } as const;
        const model = (product: string, version: string) => ctx.cloud?.getCachedModel(product, version);
        if (b.dryRun === true) return reply.send((await service().prepare(id, target, aid, input, model)).preview);
        const result = await service().apply(id, target, aid, input, model,
          (before, after) => retireDeployedObservers(ctx, id, before, after));
        recordAudit(ctx.db, { actor: user.username, action: 'acquisition-update', target: id,
          detail: `${b.action} device=${result.nodeId} acquisition=${aid}；仅更新对应采集流程，已回读配置`, result: 'ok' });
        return reply.send(result);
      });
    } catch (error) {
      if (error instanceof AcquisitionConflictError || error instanceof AdminApiError && error.status === 409) {
        return reply.code(409).send({ error: error.message });
      }
      if (error instanceof TemplateError || error instanceof AdminApiError) return failTemplate(reply, error);
      return ctx.fail(reply, error);
    }
  });
}
