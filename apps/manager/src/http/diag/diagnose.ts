/**
 * 自动诊断（C3）的 HTTP 入口与事实来源装配。
 *
 * 与诊断包同一档权限（diag:run）、同一套脱敏秘密、同样按导出人的实例授权裁剪；
 * 只读，不改任何状态，每次运行进审计。MCP 的 diagnose 工具复用这里的事实来源。
 */
import type { FastifyInstance } from 'fastify';
import { recordAudit } from '../../core/db.ts';
import { readClock } from '../../core/diag/ntp.ts';
import { redact } from '../../core/diag/redact.ts';
import { tcpProbe } from '../../core/diag/tcp.ts';
import { runDiagnosis } from '../../core/diagnosis/run.ts';
import type { FactSource } from '../../core/diagnosis/facts.ts';
import { FieldRegistry } from '../../core/edge/registry.ts';
import { missingInternalNoProxy, probeProxyEndpoint, proxyConfigured, readProxySettings } from '../../core/proxy.ts';
import { internalRouteInstalled } from '../../core/proxy-route.ts';
import type { HttpContext } from '../context.ts';
import { collectSecrets } from './secrets.ts';

/** 与代理端点的探测同一个上限：局域网设备两秒内没有握手，就当连不上 */
const DEVICE_PROBE_TIMEOUT_MS = 2_000;

export function diagnosisSource(ctx: HttpContext): FactSource {
  const { db, service, cloud, spool, deviceIdentities, presenceObservers } = ctx;
  const ntpServer = process.env['NTP_SERVER']?.trim() ?? '';
  return {
    now: () => Date.now(),
    instances: () => service.list(AbortSignal.timeout(8000)),
    health: (id) => service.health(id),
    logs: (id, tail) => service.logs(id, tail),
    hostStats: () => service.hostStats(),
    clock: async () => (ntpServer === '' ? null : readClock(ntpServer, 3000)),
    cloud: () => (cloud ? cloud.status() : null),
    spool: async () => (spool ? spool.metrics() : null),
    activeAlerts: () => (db.prepare('SELECT key FROM system_alert_state WHERE active = 1').all() as Array<{ key: string }>).map((r) => r.key),
    identityConflicts: () => deviceIdentities?.conflicts() ?? [],
    devices: (instanceId) => new FieldRegistry(db).devices(instanceId).map((d) => {
      const device = { nodeId: d.nodeId, protocol: d.protocol, address: d.address, failure: presenceObservers.failure(d.instanceId, d.nodeId)?.message ?? null };
      if (!presenceObservers.hasObservers(d.instanceId, d.nodeId)) {
        return { ...device, collector: 'unknown' as const, presence: d.online ? 'online' as const : d.lastSeen === null ? 'unknown' as const : 'offline' as const };
      }
      const state = presenceObservers.aggregate(d.instanceId, d.nodeId);
      return {
        ...device, collector: presenceObservers.hasLiveObserver(d.instanceId, d.nodeId) ? 'running' as const : 'stopped' as const,
        presence: state === undefined ? 'unknown' as const : state ? 'online' as const : 'offline' as const,
      };
    }),
    deviceProbe: async ({ host, port }) => {
      const result = await tcpProbe(host, port, DEVICE_PROBE_TIMEOUT_MS);
      return result.ok ? null : result.code ?? 'UNKNOWN';
    },
    migrations: () => (db.prepare('SELECT instance_id, phase, error FROM instance_node_migration').all() as Array<{ instance_id: string; phase: string; error: string }>)
      .map((r) => ({ instanceId: r.instance_id, phase: r.phase, error: r.error })),
    proxy: () => {
      const settings = readProxySettings();
      return {
        configured: proxyConfigured(settings),
        // 内部分流装上后，Manager 访问实例与 docker 不再依赖 NO_PROXY 的写法
        missingNoProxy: internalRouteInstalled() ? [] : missingInternalNoProxy(settings, {
          managerContainer: process.env['MANAGER_CONTAINER']?.trim() ?? '',
          instancePrefix: 'tle-nr-',
          network: process.env['INSTANCE_NETWORK'] ?? 'thinglinks-edge',
        }),
      };
    },
    proxyProbe: () => probeProxyEndpoint(readProxySettings()),
    redact: (value) => redact(value, { secrets: collectSecrets(ctx) }),
  };
}

export function registerDiagnose(api: FastifyInstance, ctx: HttpContext): void {
  const { config, db, guard } = ctx;

  api.post(`${config.basePath}/api/diag/diagnose`, async (req, reply) => {
    const user = guard(req, reply, { csrf: true, need: 'diag:run' });
    if (!user) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const locale = body['locale'] === 'en-US' ? 'en-US' : 'zh-CN';
    const instanceId = typeof body['instanceId'] === 'string' && body['instanceId'] !== '' ? body['instanceId'] : undefined;
    if (instanceId !== undefined && (!ctx.repo.get(instanceId) || !ctx.canSeeInstance(user, instanceId))) {
      return reply.code(404).send({ error: '实例不存在' });
    }
    const report = await runDiagnosis(diagnosisSource(ctx), {
      locale, visible: (id) => ctx.canSeeInstance(user, id), excerpts: true, manager: true,
      ...(instanceId !== undefined ? { instanceId } : {}),
    });
    const worst = report.findings[0];
    recordAudit(db, {
      actor: user.username, action: 'diag-diagnose', target: instanceId ?? 'all',
      detail: `${report.findings.length} 项结论${worst ? ` · 首条 ${worst.ruleId}（${worst.severity}）` : ''}${report.gaps.length ? ` · ${report.gaps.length} 项未检查` : ''}`,
      result: 'ok',
    });
    return reply.send(report);
  });
}
