import type { HostStats } from '../health/host-stats.ts';
import type { CloudState } from '../cloud/runtime.ts';
import type { AlertEvent } from '../system/alerts/types.ts';
import type { DrainReasonCode } from '../spool/drainer.ts';

export interface DashboardSection<T> {
  state: 'ok' | 'unavailable' | 'forbidden';
  data: T | null;
  updatedAt: string | null;
  error: string;
}
export interface DashboardInstances {
  total: number;
  running: number;
  stopped: number;
  abnormal: number;
  unknown: number;
  healthSampledAt: string | null;
  healthStale: boolean;
  items: Array<{ id: string; name: string; state: string; running: boolean; health: 'healthy' | 'degraded' | 'down' | 'unknown' | 'stopped' }>;
  hasMore: boolean;
}
export interface DashboardField {
  devices: { total: number; online: number; offline: number; unknown: number };
  tags: { total: number; good: number; bad: number; unknown: number };
  lastReportedAt: string | null;
}
export interface DashboardTrend {
  enabled: boolean;
  intervalSec: number;
  firstSampleAt: number | null;
  points: Array<{ t: number; loadPercent: number | null; memPercent: number | null; diskPercent: number | null }>;
}
export interface DashboardCloud {
  configured: boolean;
  state: CloudState;
  connectedAt: string | null;
  published: number;
  failed: number;
  secure: boolean;
  lastErrorAt: string | null;
}
export interface DashboardSpool {
  pending: number;
  bytes: number;
  maxBytes: number;
  usagePercent: number;
  full: boolean;
  policy: 'drop-oldest' | 'drop-newest' | 'stop-accepting';
  writeHealth: 'unknown' | 'healthy' | 'failed';
  replayed: number;
  droppedOldest: number;
  droppedNewest: number;
  rejected: number;
  replay: { running: boolean; ratePerSec: number | null; etaSec: number | null; reason: string; reasonCode: DrainReasonCode } | null;
}
export interface DashboardAlerts {
  enabled: boolean;
  active: number;
  pending: number;
  queueFull: boolean;
  lastSampleAt: string | null;
  samplingError: string;
  recent: AlertEvent[];
}
export interface DashboardSnapshot {
  generatedAt: string;
  scope: 'all' | 'assigned';
  managerUptimeSec: number;
  instances: DashboardSection<DashboardInstances>;
  field: DashboardSection<DashboardField>;
  host: DashboardSection<HostStats>;
  trend: DashboardSection<DashboardTrend>;
  cloud: DashboardSection<DashboardCloud>;
  spool: DashboardSection<DashboardSpool>;
  alerts: DashboardSection<DashboardAlerts>;
}
