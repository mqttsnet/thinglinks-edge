import type { Db } from '../db.ts';
import type { HostStats } from '../health/host-stats.ts';
import type { MetricsHistory } from '../health/metrics-history.ts';
import type { InstanceView } from '../instance/service.ts';
import type { CloudRuntime } from '../cloud/runtime.ts';
import type { Spool } from '../spool/spool.ts';
import type { SpoolDrainer } from '../spool/drainer.ts';
import type { AlertsService } from '../system/alerts/service.ts';
import { readFieldSummary, type VisibleInstances, type InstanceRuntimeEvidence } from './field-summary.ts';
import { available, unavailable, forbidden, CachedRead } from './cached-read.ts';
import type { DashboardSnapshot, DashboardSection, DashboardInstances, DashboardSpool, DashboardCloud, DashboardTrend, DashboardAlerts } from './types.ts';

export interface DashboardAccess {
  instances: boolean;
  field: boolean;
  host: boolean;
  cloud: boolean;
  alerts: boolean;
}
export interface DashboardDependencies {
  db: Db;
  listInstances: (signal: AbortSignal) => Promise<InstanceView[]>;
  readHost: () => Promise<HostStats>;
  metrics?: Pick<MetricsHistory, 'latest' | 'query' | 'fineStepSec'> | undefined;
  cloud?: Pick<CloudRuntime, 'status'> | undefined;
  spool?: Pick<Spool, 'metrics'> | undefined;
  drainer?: Pick<SpoolDrainer, 'progress'> | undefined;
  alerts?: Pick<AlertsService, 'config' | 'events'> | undefined;
  now?: () => number;
  uptime?: () => number;
  cacheMs?: number;
  timeoutMs?: number;
}

const priority: Record<DashboardInstances['items'][number]['health'], number> = { down: 0, degraded: 1, unknown: 2, healthy: 3, stopped: 4 };
const stoppedStates = new Set(['exited', 'created', 'stopped']);
const downStates = new Set(['dead', 'missing', 'restarting', 'removing']);
// Keep the same explicit unavailable states as the field page. An unfamiliar
// status must not invent an offline transition; an unconfirmed online is unknown.
const unavailableFieldStates = new Set(['exited', 'created', 'paused', 'restarting', 'missing', 'dead', 'removing']);

function fieldRuntime(inventory: InstanceView[] | null): InstanceRuntimeEvidence | undefined {
  if (inventory === null) return undefined;
  return new Map(inventory.map(instance => [instance.id, instance.running ? 'running'
    : unavailableFieldStates.has(instance.state) ? 'unavailable' : 'unknown']));
}

export class DashboardService {
  #deps: DashboardDependencies;
  #now: () => number;
  #instances: CachedRead<InstanceView[]>;
  #host: CachedRead<HostStats>;
  #spool: CachedRead<DashboardSpool>;
  constructor(deps: DashboardDependencies) {
    this.#deps = deps; this.#now = deps.now ?? Date.now;
    const options = { now: this.#now, ttl: deps.cacheMs ?? 5000, timeout: deps.timeoutMs ?? 4000 };
    this.#instances = new CachedRead(deps.listInstances, { ...options, error: '实例运行状态暂时无法读取，请稍后刷新' });
    this.#host = new CachedRead(deps.readHost, { ...options, error: '资源指标暂时无法读取，请稍后刷新' });
    this.#spool = new CachedRead(async () => {
      if (!deps.spool) throw new Error('spool unavailable');
      const m = await deps.spool.metrics();
      const p = deps.drainer?.progress(m.pending);
      return { pending: m.pending, bytes: m.bytes, maxBytes: m.maxBytes, usagePercent: m.usagePercent,
        full: m.full, policy: m.policy, writeHealth: m.writeHealth, replayed: m.replayed,
        droppedOldest: m.droppedOldest, droppedNewest: m.droppedNewest, rejected: m.rejected,
        replay: p ? { running: p.running, ratePerSec: p.ratePerSec, etaSec: p.etaSec, reason: p.reason, reasonCode: p.reasonCode } : null };
    }, { ...options, error: '缓存状态暂时无法读取，请稍后刷新' });
  }

  async get(visible: VisibleInstances, access: DashboardAccess): Promise<DashboardSnapshot> {
    const now = this.#now();
    // In-memory sections stay independent of slow Docker/filesystem reads.
    const trend = this.#read(access.host, () => this.#trend(now), '资源趋势暂时无法读取');
    const cloud = this.#read(access.cloud, () => this.#cloud(), '当前部署未提供可用的云连接状态');
    const alerts = this.#read(access.alerts, () => this.#alerts(), '运维告警暂时无法读取');
    const [inventory, host, spool] = await Promise.all([
      access.instances ? this.#instances.get() : forbidden<InstanceView[]>(),
      access.host ? this.#host.get() : forbidden<HostStats>(),
      access.cloud ? this.#spool.get() : forbidden<DashboardSpool>(),
    ]);
    // Only display devices online when their instance can currently collect.
    // A failed inventory still returns SQL totals/quality, with unconfirmed online
    // counts moved to unknown. This projection never writes observed presence.
    const field = this.#read(access.field, () => readFieldSummary(this.#deps.db, visible, fieldRuntime(inventory.data)), '现场台账暂时无法读取');
    let instances: DashboardSection<DashboardInstances>;
    if (inventory.data === null) instances = { ...inventory, data: null };
    else {
      try { instances = { ...inventory, data: this.#instanceSummary(inventory.data, visible, this.#now()) }; }
      catch { instances = unavailable('实例健康采样暂时无法读取'); }
    }
    return { generatedAt: new Date(this.#now()).toISOString(), scope: visible === 'all' ? 'all' : 'assigned',
      managerUptimeSec: Math.floor(this.#deps.uptime?.() ?? process.uptime()), instances, field, host, trend, cloud, spool, alerts };
  }

  #read<T>(allowed: boolean, read: () => T, error: string): DashboardSection<T> {
    if (!allowed) return forbidden();
    try { return available(read(), this.#now()); } catch { return unavailable(error); }
  }

  #instanceSummary(inventory: InstanceView[], visible: VisibleInstances, now: number): DashboardInstances {
    const sample = this.#deps.metrics?.latest();
    const stale = !sample || now - sample.t > Math.max(30_000, (this.#deps.metrics?.fineStepSec ?? 10) * 3000) || sample.t > now;
    const items = inventory.filter(i => visible === 'all' || visible.has(i.id)).map(i => {
      let health: DashboardInstances['items'][number]['health'];
      if (stoppedStates.has(i.state) && !i.running) health = 'stopped';
      else if (downStates.has(i.state)) health = 'down';
      else if (i.state === 'paused') health = 'degraded';
      else health = i.running && !stale ? sample?.instances[i.id]?.verdict ?? 'unknown' : 'unknown';
      return { id: i.id, name: i.name, state: i.state, running: i.running, health };
    });
    const byHealth = (health: string) => items.filter(i => i.health === health).length;
    return { total: items.length, running: items.filter(i => i.running).length, stopped: byHealth('stopped'),
      abnormal: byHealth('down') + byHealth('degraded'), unknown: byHealth('unknown'),
      healthSampledAt: sample ? new Date(sample.t).toISOString() : null, healthStale: stale,
      items: items.sort((a, b) => priority[a.health] - priority[b.health] || a.id.localeCompare(b.id)).slice(0, 6), hasMore: items.length > 6 };
  }

  #trend(now: number): DashboardTrend {
    const metrics = this.#deps.metrics;
    if (!metrics) return { enabled: false, intervalSec: 0, firstSampleAt: null, points: [] };
    const series = metrics.query(600, now);
    return { enabled: true, intervalSec: metrics.fineStepSec, firstSampleAt: series.firstSampleAt,
      points: series.points.map(p => ({ t: p.t, loadPercent: p.host.loadPercent, memPercent: p.host.memPercent, diskPercent: p.host.diskPercent })) };
  }

  #cloud(): DashboardCloud {
    if (!this.#deps.cloud) throw new Error('cloud unavailable');
    const c = this.#deps.cloud.status();
    return { configured: c.configured, state: c.state, connectedAt: c.connectedAt, published: c.published,
      failed: c.failed, secure: c.secure, lastErrorAt: c.lastErrorAt };
  }

  #alerts(): DashboardAlerts {
    if (!this.#deps.alerts) throw new Error('alerts unavailable');
    const events = this.#deps.alerts.events(5);
    return { enabled: this.#deps.alerts.config().enabled, active: events.active, pending: events.pending,
      queueFull: events.queueFull, lastSampleAt: events.lastSampleAt, samplingError: events.samplingError, recent: events.items };
  }
}
