/**
 * 诊断事实快照（C3）。
 *
 * 全部来自已有的读接口：实例台账与三层健康、实例日志、主机读数、时钟、云链路、断网缓存、
 * 运维告警、设备编码冲突、子设备在线状态、节点迁移日志、Manager 自己的出网代理。
 * 取不到的项记进 gaps —— 规则对缺失的事实一律不下结论，测不到不等于正常。
 *
 * 日志在这里就脱敏：规则只拿它匹配故障特征，命中的行会作为证据摘录回给有日志权限的人。
 */
import type { CloudStatus } from '../cloud/runtime.ts';
import type { IdentityConflict } from '../edge/device-identity.ts';
import type { ClockResult } from '../diag/types.ts';
import type { HostStats } from '../health/host-stats.ts';
import type { InstanceHealth } from '../health/probes.ts';
import type { InstanceView } from '../instance/service.ts';
import type { SpoolMetrics } from '../spool/spool.ts';
import { text, type Gap } from './engine.ts';

/** 每个实例读多少行日志：够看一次启动全过程，又不至于让诊断变慢 */
export const LOG_TAIL = 500;

export interface InstanceFacts {
  id: string;
  name: string;
  imageTag: string;
  memLimitMb: number;
  state: string;
  running: boolean;
  /** 探针失败时为 null */
  health: InstanceHealth | null;
  /** 已脱敏的日志尾巴；读不到为 null */
  log: string[] | null;
  /** 日志是否从容器启动起就完整（行数没到上限） */
  logComplete: boolean;
  devices: { total: number; offline: string[]; unknown: number };
  /** 需要人工处理的节点迁移 */
  migration: { phase: string; error: string } | null;
}

/** error 为 null 表示连得上；endpoint 只含主机和端口 */
export interface ProxyProbe { endpoint: string; error: string | null }

export interface DiagnosisFacts {
  now: number;
  /** probe：代理端点的 TCP 探测；没配代理、没探或探测本身出错为 null */
  proxy: { configured: boolean; missingNoProxy: string[]; probe?: ProxyProbe | null };
  host: { memPercent: number | null; diskPercent: number | null; diskFreeGb: number | null } | null;
  /** null：没配时钟源或读失败（见 gaps） */
  clock: { offsetMs: number; server: string } | null;
  cloud: Pick<CloudStatus, 'configured' | 'state' | 'lastError' | 'lastErrorAt' | 'connectedAt' | 'secure' | 'rejectUnauthorized'> | null;
  spool: {
    usagePercent: number; full: boolean; policy: string; dropped: number; rejected: number;
    writeError: string; corrupt: string | null;
  } | null;
  /** 正在告警的运维告警键：cloud、spool-high、spool-write、disk、instance:<id>、certificate:<id> */
  activeAlerts: string[];
  identityConflicts: Array<Pick<IdentityConflict, 'nodeId' | 'instanceId' | 'owners' | 'count' | 'lastAt'>>;
  instances: InstanceFacts[];
}

export interface FactSource {
  now: () => number;
  instances: () => Promise<InstanceView[]>;
  health: (id: string) => Promise<InstanceHealth>;
  logs: (id: string, tail: number) => Promise<string>;
  hostStats: () => Promise<HostStats>;
  /** 没配时钟源返回 null */
  clock: () => Promise<ClockResult | null>;
  /** 没接云运行期返回 null */
  cloud: () => CloudStatus | null;
  spool: () => Promise<SpoolMetrics | null>;
  activeAlerts: () => string[];
  identityConflicts: () => IdentityConflict[];
  devices: (instanceId: string) => Array<{ nodeId: string; presence: 'online' | 'offline' | 'unknown' }>;
  migrations: () => Array<{ instanceId: string; phase: string; error: string }>;
  proxy: () => { configured: boolean; missingNoProxy: string[] };
  /** 没配代理返回 null */
  proxyProbe?: () => Promise<ProxyProbe | null>;
  /** 按运行时持有的秘密逐值脱敏 */
  redact: (value: string) => string;
}

export interface CollectOptions {
  /** 只看一台实例 */
  instanceId?: string;
  /** 调用方能看到的实例 */
  visible: (instanceId: string) => boolean;
}

const MANUAL_MIGRATION = new Set(['manual_required', 'rolled_back_dirty']);

async function tryGet<T>(item: string, gaps: Gap[], reason: (message: string) => Gap['reason'], fn: () => Promise<T> | T): Promise<T | null> {
  try {
    return await fn();
  } catch (error) {
    gaps.push({ item, reason: reason((error as Error).message) });
    return null;
  }
}

export async function collectFacts(source: FactSource, options: CollectOptions): Promise<{ facts: DiagnosisFacts; gaps: Gap[] }> {
  const gaps: Gap[] = [];
  const failed = (zh: string, en: string) => (message: string) => text(`${zh}：${message}`, `${en}: ${message}`);

  const inventory = (await tryGet('instances', gaps, failed('读不到实例列表', 'Could not list instances'), source.instances)) ?? [];
  const chosen = inventory.filter((i) => options.visible(i.id) && (options.instanceId === undefined || i.id === options.instanceId));
  const migrations = (await tryGet('migrations', gaps, failed('读不到节点迁移记录', 'Could not read node migrations'), source.migrations)) ?? [];

  const instances = await Promise.all(chosen.map(async (view): Promise<InstanceFacts> => {
    const health = await tryGet(`health:${view.id}`, gaps, failed(`实例 ${view.id} 健康探测失败`, `Health probe failed for instance ${view.id}`), () => source.health(view.id));
    const raw = await tryGet(`logs:${view.id}`, gaps, failed(`读不到实例 ${view.id} 的日志`, `Could not read logs of instance ${view.id}`), () => source.logs(view.id, LOG_TAIL));
    const log = raw === null ? null : source.redact(raw).split('\n').map((l) => l.trimEnd()).filter((l) => l !== '');
    const devices = (await tryGet(`devices:${view.id}`, gaps, failed(`读不到实例 ${view.id} 的设备状态`, `Could not read devices of instance ${view.id}`), () => source.devices(view.id))) ?? [];
    const migration = migrations.find((m) => m.instanceId === view.id && MANUAL_MIGRATION.has(m.phase));
    return {
      id: view.id, name: view.name, imageTag: view.imageTag, memLimitMb: view.memLimit, state: view.state, running: view.running,
      health, log, logComplete: log !== null && log.length < LOG_TAIL,
      devices: {
        total: devices.length,
        offline: devices.filter((d) => d.presence === 'offline').map((d) => d.nodeId),
        unknown: devices.filter((d) => d.presence === 'unknown').length,
      },
      migration: migration ? { phase: migration.phase, error: migration.error } : null,
    };
  }));

  const hostStats = await tryGet('host', gaps, failed('读不到主机资源', 'Could not read host resources'), source.hostStats);
  const host = hostStats ? {
    memPercent: hostStats.memReliable ? hostStats.memPercent : null,
    diskPercent: hostStats.diskPercent,
    diskFreeGb: hostStats.diskTotalGb !== null && hostStats.diskUsedGb !== null ? Math.round((hostStats.diskTotalGb - hostStats.diskUsedGb) * 10) / 10 : null,
  } : null;
  if (hostStats && !hostStats.memReliable) gaps.push({ item: 'host-memory', reason: text('主机内存读数不可信（读不到 MemAvailable），未检查内存', 'Host memory reading is unreliable (no MemAvailable), memory not checked') });

  const clockResult = await tryGet('clock', gaps, failed('时钟查询失败', 'Clock query failed'), source.clock);
  let clock: DiagnosisFacts['clock'] = null;
  if (clockResult === null && !gaps.some((g) => g.item === 'clock')) {
    gaps.push({ item: 'clock', reason: text('未配置 NTP_SERVER，没有检查时钟偏差', 'NTP_SERVER is not set, so clock drift was not checked') });
  } else if (clockResult) {
    // note 是中文的对时说明，英文报告里只说结论
    if (clockResult.offsetMs === undefined) gaps.push({ item: 'clock', reason: text(`时钟源没有应答：${clockResult.note}`, `Clock source ${clockResult.server ?? ''} did not answer, so clock drift was not checked`) });
    else clock = { offsetMs: clockResult.offsetMs, server: clockResult.server ?? '' };
  }

  const cloudStatus = await tryGet('cloud', gaps, failed('读不到云链路状态', 'Could not read cloud link status'), source.cloud);
  const cloud = cloudStatus ? {
    configured: cloudStatus.configured, state: cloudStatus.state, lastError: source.redact(cloudStatus.lastError),
    lastErrorAt: cloudStatus.lastErrorAt, connectedAt: cloudStatus.connectedAt, secure: cloudStatus.secure, rejectUnauthorized: cloudStatus.rejectUnauthorized,
  } : null;

  const metrics = await tryGet('spool', gaps, failed('读不到断网缓存状态', 'Could not read offline buffer status'), source.spool);
  const spool = metrics ? {
    usagePercent: metrics.usagePercent, full: metrics.full, policy: metrics.policy,
    dropped: metrics.droppedOldest + metrics.droppedNewest, rejected: metrics.rejected,
    // 损坏也会把 writeHealth 记为 failed，但追加照常成功：没有写入错误时不能再算一次「写不进磁盘」
    writeError: metrics.writeHealth === 'failed'
      ? source.redact(metrics.lastAppendError || metrics.lastFlushError || (metrics.corruption ? '' : 'unknown')) : '',
    corrupt: metrics.corruption ? source.redact(JSON.stringify(metrics.corruption)) : null,
  } : null;

  const proxyProbe = source.proxyProbe
    ? await tryGet('proxy', gaps, failed('探测出网代理失败', 'Could not probe the outbound proxy'), source.proxyProbe)
    : null;

  const activeAlerts = (await tryGet('alerts', gaps, failed('读不到运维告警', 'Could not read operations alerts'), source.activeAlerts)) ?? [];
  const conflicts = (await tryGet('identities', gaps, failed('读不到设备编码冲突', 'Could not read device identity conflicts'), source.identityConflicts)) ?? [];

  return {
    facts: {
      now: source.now(),
      proxy: { ...source.proxy(), probe: proxyProbe },
      host, clock, cloud, spool,
      activeAlerts: activeAlerts.filter((key) => !key.startsWith('instance:') || chosen.some((i) => `instance:${i.id}` === key)),
      identityConflicts: conflicts
        .filter((c) => chosen.some((i) => i.id === c.instanceId))
        .map((c) => ({ nodeId: c.nodeId, instanceId: c.instanceId, owners: c.owners.filter(options.visible), count: c.count, lastAt: c.lastAt })),
      instances,
    },
    gaps,
  };
}
