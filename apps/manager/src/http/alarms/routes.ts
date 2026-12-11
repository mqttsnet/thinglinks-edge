/**
 * 点位告警接口。
 *
 * - 查看（活动告警、事件、规则）：field:view，并按实例授权过滤 —— 告警里有实例名和读数。
 * - 确认、抑制：落在单台实例上的运行动作，要 instance:operate 且对该实例有 operate 授权。
 * - 规则与 Webhook：system:manage。Webhook 把现场事件送出本机，规则决定什么算异常，都是治理动作。
 *   异常检测的批量开启、重新学习同属规则管理。
 * - 学到的基线（每小时正常范围）：与规则同样按实例授权查看。
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { HttpContext } from '../context.ts';
import { canInstance } from '../../core/auth/authz.ts';
import type { PointAlarmService } from '../../core/alarms/service.ts';
import { PointAlarmError } from '../../core/alarms/types.ts';

function body(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PointAlarmError('请求体必须是对象');
  return value as Record<string, unknown>;
}

export function registerPointAlarms(api: FastifyInstance, ctx: HttpContext, service: PointAlarmService): void {
  const base = `${ctx.config.basePath}/api/alarms`;
  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof PointAlarmError) return reply.code(error.statusCode).send({ error: error.message });
    throw error;
  };
  const visible = (user: { username: string; role: string }) => (instanceId: string) => ctx.canSeeInstance(user, instanceId);
  const operable = (user: { username: string; role: string }, instanceId: string) =>
    canInstance(user.role, 'instance:operate', user.role === 'admin' ? undefined : ctx.users.grantFor(user.username, instanceId));

  api.get(base, (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: false, need: 'field:view' });
    if (!user) return;
    const items = service.alarms(visible(user)).map((item) => ({ ...item, operable: operable(user, item.instanceId) }));
    return reply.send({ items, ...service.activeCount(visible(user)) });
  });
  api.get(`${base}/summary`, (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: false, need: 'field:view' });
    if (!user) return;
    return reply.send(service.activeCount(visible(user)));
  });
  api.get(`${base}/events`, (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const instanceId = typeof query['instanceId'] === 'string' ? query['instanceId'] : undefined;
    const user = instanceId
      ? ctx.guard(req, reply, { csrf: false, need: 'instance:view', instance: instanceId })
      : ctx.guard(req, reply, { csrf: false, need: 'field:view' });
    if (!user) return;
    const numbers = ['limit', 'before'];
    if (Object.keys(query).some((key) => ![...numbers, 'instanceId'].includes(key))
      || numbers.some((key) => query[key] !== undefined && (typeof query[key] !== 'string' || !/^\d{1,15}$/.test(query[key] as string)))) {
      return reply.code(400).send({ error: '事件分页参数不正确' });
    }
    try {
      return reply.send(service.events({
        limit: query['limit'] === undefined ? 100 : Number(query['limit']),
        before: query['before'] === undefined ? undefined : Number(query['before']),
        instanceId, visible: visible(user),
      }));
    } catch (error) { return fail(reply, error); }
  });

  // ── 确认 / 抑制 ─────────────────────────────────────────
  const operate = (path: string, run: (ruleId: string, input: Record<string, unknown>, actor: string) => unknown) => {
    api.post(`${base}/:ruleId/${path}`, (req, reply) => {
      const rule = service.rule((req.params as { ruleId: string }).ruleId);
      // 规则不存在时先过一遍不指名实例的判权，未登录的人看不到「这条规则存在与否」
      if (!rule) {
        if (!ctx.guard(req, reply, { csrf: true, need: 'field:view' })) return;
        return reply.code(404).send({ error: '规则不存在' });
      }
      const user = ctx.guard(req, reply, { csrf: true, need: 'instance:operate', instance: rule.instanceId });
      if (!user) return;
      try { return reply.send(run(rule.id, body(req.body ?? {}), user.username)); } catch (error) { return fail(reply, error); }
    });
  };
  operate('ack', (ruleId, input, actor) => {
    if (Object.keys(input).some((key) => key !== 'note')) throw new PointAlarmError('只接受 note 字段');
    return service.acknowledge(ruleId, actor, input['note'] === undefined ? '' : input['note'] as string);
  });
  operate('suppress', (ruleId, input, actor) => {
    if (Object.keys(input).some((key) => key !== 'minutes')) throw new PointAlarmError('只接受 minutes 字段');
    return service.suppress(ruleId, input['minutes'], actor);
  });

  // ── 规则 ───────────────────────────────────────────────
  api.get(`${base}/rules`, (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: false, need: 'field:view' });
    if (!user) return;
    return reply.send({ items: ctx.visibleOnly(user, service.rules()) });
  });
  api.post(`${base}/rules`, (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'system:manage' });
    if (!user) return;
    try { return reply.code(201).send(service.createRule(req.body, user.username)); } catch (error) { return fail(reply, error); }
  });
  api.put(`${base}/rules/:id`, (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'system:manage' });
    if (!user) return;
    try { return reply.send(service.updateRule((req.params as { id: string }).id, req.body, user.username)); } catch (error) { return fail(reply, error); }
  });
  api.post(`${base}/rules/:id/relearn`, (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'system:manage' });
    if (!user) return;
    try { return reply.send(service.relearn((req.params as { id: string }).id, user.username)); } catch (error) { return fail(reply, error); }
  });
  api.get(`${base}/rules/:id/baseline`, (req, reply) => {
    const rule = service.rule((req.params as { id: string }).id);
    if (!rule) {
      if (!ctx.guard(req, reply, { csrf: false, need: 'field:view' })) return;
      return reply.code(404).send({ error: '规则不存在' });
    }
    if (!ctx.guard(req, reply, { csrf: false, need: 'instance:view', instance: rule.instanceId })) return;
    if (rule.kind !== 'anomaly') return reply.code(409).send({ error: '只有异常检测规则有学到的基线' });
    return reply.send({ ruleId: rule.id, baseline: service.baselineSummary(rule) });
  });
  api.post(`${base}/anomaly/enable`, (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'system:manage' });
    if (!user) return;
    try { return reply.code(201).send(service.enableAnomaly(req.body, user.username)); } catch (error) { return fail(reply, error); }
  });
  api.delete(`${base}/rules/:id`, (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'system:manage' });
    if (!user) return;
    try { service.deleteRule((req.params as { id: string }).id, user.username); return reply.code(204).send(); } catch (error) { return fail(reply, error); }
  });

  // ── Webhook ────────────────────────────────────────────
  api.get(`${base}/webhook`, (req, reply) => {
    if (!ctx.guard(req, reply, { csrf: false, need: 'system:manage' })) return;
    return reply.send(service.webhook());
  });
  api.put(`${base}/webhook`, (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'system:manage' });
    if (!user) return;
    try { return reply.send(service.saveWebhook(req.body, user.username)); } catch (error) { return fail(reply, error); }
  });
  api.post(`${base}/webhook/test`, async (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'system:manage' });
    if (!user) return;
    try { return reply.send(await service.testWebhook(user.username)); } catch (error) { return fail(reply, error); }
  });
}
