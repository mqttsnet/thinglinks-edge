import { runDiagnosis } from '../core/diagnosis/run.ts';
import { diagnosisSource } from './diag/diagnose.ts';
import { registerProtocolDiagnostics } from './instance/protocol-diagnostics.ts';
import { registerAgentTokens } from './agents/tokens.ts';
import { registerMcp } from './agents/mcp.ts';
import { registerPointAlarms } from './alarms/routes.ts';
import { registerEdgeProtocolDiagnostics } from './edge/protocol-diagnostics.ts';
/**
 * Manager HTTP 服务装配。
 *
 * 这里只做「装什么、装在哪个作用域」，具体路由在 ./session ./instances ./sso
 * ./proxy ./console 各自的模块里。作用域划分是有意为之，不是风格问题 ——
 * 见下面 addContentTypeParser 处的说明。
 */
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { AuditStore } from '../core/audit/store.ts';
import { registerAudit } from './system/audit.ts';
import { registerAuditHooks } from './system/audit-hooks.ts';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { createContext, type ServerDeps } from './context.ts';
import { registerSession } from './auth/session.ts';
import { registerInstances } from './instance/crud.ts';
import { registerMetrics } from './health/metrics.ts';
import { registerSso } from './instance/sso.ts';
import { registerIngest } from './edge/ingest.ts';
import { registerDeviceIdentities } from './edge/identities.ts';
import { registerDeviceIngress } from './edge/device-ingress.ts';
import { registerField } from './edge/field.ts';
import { registerBackup } from './archive/backup.ts';
import { registerCloud } from './cloud/config.ts';
import { registerCloudModel } from './cloud/model.ts';
import { registerCloudDevices } from './cloud/devices.ts';
import { registerCloudPresence } from './cloud/presence.ts';
import { registerEdgeCommands } from './edge/commands.ts';
import { registerDiag } from './diag/index.ts';
import { registerTemplates } from './instance/templates.ts';
import { registerFlows } from './instance/flows.ts';
import { registerUsers } from './auth/users.ts';
import { registerSettings } from './auth/settings.ts';
import { registerSetup } from './auth/setup.ts';
import { registerVersion } from './version.ts';
import { registerProduct } from './product.ts';
import { registerProxy } from './instance/proxy.ts';
import { registerConsole } from './console.ts';
import { registerNpmRegistry } from './nodes/registry.ts';
import { registerNodeCatalog } from './nodes/catalog.ts';
import { registerProtocols } from './protocols/catalog.ts';
import { registerEditorOriginGate } from './editor-origin-server.ts';
import { registerEditorOriginEntry } from './instance/editor-origin-entry.ts';
import { registerEditorAccess } from './instance/editor-access.ts';
import { registerDataPolicyRoutes } from './system/data-policy.ts';
import { registerSystemAlerts } from './system/alerts.ts';
import { registerDashboard } from './system/dashboard.ts';

export type { ServerDeps } from './context.ts';

/**
 * Trust forwarded client addresses only when the deployment names its proxy.
 * An omitted value is fail-closed so a directly exposed Manager cannot accept attacker supplied
 * X-Forwarded-For values as login-rate-limit identities.
 */
export function trustProxySetting(env: NodeJS.ProcessEnv = process.env): boolean | string[] {
  const raw = env['TRUST_PROXY']?.trim();
  if (!raw || raw.toLowerCase() === 'false') return false;
  const values = [...new Set(raw.split(',').map(value => value.trim().toLowerCase()))];
  const valid = values.length > 0 && values.every(value => {
    if (['loopback', 'linklocal', 'uniquelocal'].includes(value.toLowerCase())) return true;
    const slash = value.indexOf('/');
    const address = slash < 0 ? value : value.slice(0, slash);
    if (isIP(address) === 0) return false;
    if (slash < 0) return true;
    const suffix = value.slice(slash + 1);
    if (!/^\d{1,3}$/.test(suffix)) return false;
    const prefix = Number(suffix);
    // /0 等价于信任所有转发来源，无法形成可审计的代理边界。
    return Number.isInteger(prefix) && prefix > 0 && prefix <= (isIP(address) === 4 ? 32 : 128);
  });
  if (!valid) throw new Error('TRUST_PROXY 必须填写代理的 IP、非零 CIDR 或 loopback/linklocal/uniquelocal；不能设为 true 或任意网段');
  return values;
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const ctx = createContext(deps);
  const app = Fastify({ logger: false, trustProxy: trustProxySetting() });

  app.register(cookie);
  const audit = new AuditStore(deps.db, randomUUID());
  registerAuditHooks(app, ctx, audit);
  let auditTimer: NodeJS.Timeout | undefined;
  const maintainAudit = () => { try { audit.prune(); } catch { app.log.error('审计自动清理失败，原记录已保留'); } };
  app.addHook('onReady', async () => { maintainAudit(); auditTimer = setInterval(maintainAudit, 60_000); auditTimer.unref(); });
  app.addHook('onClose', async () => { if (auditTimer) clearInterval(auditTimer); });
  registerEditorOriginGate(app, ctx);
  registerEditorOriginEntry(app, ctx);

  /*
   * API 与免密跳转放在独立插件作用域内。
   * 这样宽松的 JSON 解析器只作用于此，不与 @fastify/http-proxy 自己的
   * application/json 解析器冲突 —— Fastify 插件本身就是封装边界。
   */
  app.register(async (api) => {
    /*
     * 容忍空的 JSON 请求体：stop / delete / reset 本无请求体，
     * 但客户端（浏览器 fetch、curl）习惯性带 content-type: application/json，
     * Fastify 默认会因此 400。这是真实客户端的常见行为，服务端应当接受。
     */
    api.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
      const text = String(body).trim();
      if (text === '') return done(null, {});
      try {
        done(null, JSON.parse(text));
      } catch {
        done(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 }), undefined);
      }
    });

    registerSetup(api, ctx);
    registerSession(api, ctx);
    registerSettings(api, ctx);
    registerAudit(api, ctx, audit);
    if (deps.dataPolicy) registerDataPolicyRoutes(api, ctx, deps.dataPolicy);
    if (deps.alerts) registerSystemAlerts(api, ctx, deps.alerts);
    registerDashboard(api, ctx, { alerts: deps.alerts });
    if (deps.pointAlarms) registerPointAlarms(api, ctx, deps.pointAlarms);
    if (deps.agentTokens) {
      registerAgentTokens(api, ctx, deps.agentTokens);
      registerMcp(api, ctx, {
        tokens: deps.agentTokens,
        tools: {
          db: deps.db, history: ctx.valueHistory, observers: ctx.presenceObservers,
          listInstances: () => ctx.service.list(AbortSignal.timeout(4000)),
          health: (id) => ctx.service.health(id),
          latestMetrics: ctx.metrics ? () => ctx.metrics!.latest() : undefined,
          alerts: deps.alerts,
          pointAlarms: deps.pointAlarms,
          diagnose: (options) => runDiagnosis(diagnosisSource(ctx), { ...options, excerpts: false }),
        },
      });
    }
    registerInstances(api, ctx);
    registerMetrics(api, ctx);
    registerSso(api, ctx);
    registerEditorAccess(api, ctx);
    registerIngest(api, ctx);
    registerDeviceIdentities(api, ctx);
    registerDeviceIngress(api, ctx);
    registerField(api, ctx);
    registerBackup(api, ctx);
    registerCloud(api, ctx);
    registerCloudModel(api, ctx);
    registerCloudDevices(api, ctx);
    registerCloudPresence(api, ctx);
    if (deps.commandBridge) registerEdgeCommands(api, ctx, deps.commandBridge);
    if (deps.protocolDiagnostics) { registerProtocolDiagnostics(api, ctx); registerEdgeProtocolDiagnostics(api, ctx); }
    registerDiag(api, ctx);
    registerTemplates(api, ctx);
    registerFlows(api, ctx);
    registerUsers(api, ctx);
    registerVersion(api, ctx);
    registerProduct(api, ctx);

    /*
     * 节点管理（01 号文 5.7）。没配私有源就整套不挂 —— 见 ServerDeps.nodeStore。
     * 两组路由分开注册：/npm/** 是给 npm 与编辑器读的（不鉴权，理由见该文件），
     * /api/nodes/** 是管理面（node:view / node:manage）。
     */
    if (deps.nodeStore && deps.nodeCatalog) {
      registerProtocols(api, ctx, { store: deps.nodeStore, catalog: deps.nodeCatalog });
      registerNpmRegistry(api, ctx, {
        store: deps.nodeStore,
        catalog: deps.nodeCatalog,
        internalBase: deps.npmRegistryUrl ?? `${ctx.config.basePath}/npm/`,
        upstream: deps.nodeUpstream,
        platformPackages: deps.platformPackages,
      });
      registerNodeCatalog(api, ctx, {
        store: deps.nodeStore, catalog: deps.nodeCatalog,
        migrationService: ctx.migrationService,
        sources: deps.nodeSources, upstream: deps.nodeUpstream,
      });
    }
  });

  registerProxy(app, ctx);
  if (deps.alerts) app.addHook('preClose', async () => { await deps.alerts!.close(); });
  app.addHook('onClose', async () => { ctx.disposeEditorSessions(); });
  if (deps.commandBridge) app.addHook('onClose', async () => { await deps.commandBridge!.close(); });
  if (deps.protocolDiagnostics) app.addHook('onClose', async () => { await deps.protocolDiagnostics!.close(); });
  if (deps.presence) app.addHook('onClose', async () => { await deps.presence!.close(); });

  /*
   * 存活探针。带前缀的那个是给外层反代/负载均衡探的。
   *
   * 同时再注册一个**不带前缀**的 /healthz：容器自身的 HEALTHCHECK 探的是
   * 127.0.0.1:19100，那是容器内部视角，与 EXTERNAL_URL 里的挂载前缀毫无关系 ——
   * 前缀是给外层反代用的。只注册带前缀的那个，会让挂在子路径下的部署
   * （EXTERNAL_URL=https://portal.corp.com/nodered）里 HEALTHCHECK 恒定 404：
   * 容器被判 unhealthy，而进程其实完全正常。Swarm 会照着这个判断反复重启它，
   * Portainer 上则是一片红 —— 排查方向还会被带偏到「服务起不来」。
   *
   * basePath 为空时两者同路径，重复注册会让 Fastify 直接抛错，故加判断。
   */
  app.get(`${ctx.config.basePath}/healthz`, async () => ({ ok: true }));
  if (ctx.config.basePath !== '') {
    app.get('/healthz', async () => ({ ok: true }));
  }

  // 只有显式配了 webRoot 才托管。宿主开发态走 Vite，不该由 Manager 兜底 ——
  // 兜底会让「前端没构建」表现成一个陈旧页面，而不是一眼可见的连不上。
  if (deps.webRoot && existsSync(join(deps.webRoot, 'index.html'))) {
    registerConsole(app, ctx.config, deps.webRoot);
  }

  return app;
}
