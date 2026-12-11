import type { FastifyInstance } from 'fastify';
import type { HttpContext } from '../context.ts';
import type { AlertsService } from '../../core/system/alerts/service.ts';
import { readHostStats } from '../../core/health/host-stats.ts';
import { DashboardService } from '../../core/dashboard/service.ts';

/** HTTP owns authorization; core only receives an explicit visible instance scope. */
export function registerDashboard(api: FastifyInstance, ctx: HttpContext, options: { alerts?: AlertsService | undefined } = {}): void {
  const dashboard = new DashboardService({ db: ctx.db,
    listInstances: signal => ctx.service.list(signal), readHost: () => readHostStats(ctx.config.dataDir),
    metrics: ctx.metrics, cloud: ctx.cloud, spool: ctx.spool, drainer: ctx.drainer, alerts: options.alerts });
  api.get(`${ctx.config.basePath}/api/dashboard`, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const user = ctx.guard(req, reply, { csrf: false, need: 'system:view' });
    if (!user) return;
    const visible = user.role === 'admin' ? 'all' : new Set(ctx.users.grants(user.username).map(grant => grant.instanceId));
    return reply.send(await dashboard.get(visible, {
      instances: ctx.can(user, 'instance:list'), field: ctx.can(user, 'field:view'),
      host: ctx.can(user, 'system:view'), cloud: ctx.can(user, 'cloud:view'), alerts: ctx.can(user, 'system:manage'),
    }));
  });
}
