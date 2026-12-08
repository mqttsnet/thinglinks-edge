import { request } from './client';

export interface DataPolicyConfig {
  historyMaxRows: number;
  historyMinGapSec: number;
  spoolMaxBytes: number;
  spoolFullPolicy: 'drop-oldest' | 'drop-newest' | 'stop-accepting';
  replayRatePerSec: number;
}

export interface DataPolicyView {
  revision: number;
  config: DataPolicyConfig;
  configSource: 'deployment' | 'saved';
  effective: DataPolicyConfig & {
    replayRunning: boolean;
  };
  usage: {
    historyRows: number;
    spoolBytes: number;
    spoolPending: number;
    spoolUsagePercent: number;
  };
  apply: {
    history: string;
    spool: string;
    replay: string;
  };
  logs: {
    configurable: false;
    maxFileBytes: number;
    maxFiles: number;
  };
  updatedAt?: string;
  updatedBy?: string;
}

export const systemSettingsApi = {
  dataPolicy: () => request<DataPolicyView>('/api/system/data-policy'),
  saveDataPolicy: (config: DataPolicyConfig, expectedRevision: number, confirmLoss = false) =>
    request<DataPolicyView>('/api/system/data-policy', {
      method: 'PUT',
      body: JSON.stringify({ config, expectedRevision, confirmLoss }),
    }),
};

export interface AlertConfig {
  revision: number;
  enabled: boolean;
  debounceSec: number;
  recoverySec: number;
  cloudOfflineSec: number;
  spoolPercent: number;
  diskPercent: number;
  restartCount: number;
  restartWindowSec: number;
  certificateDays: number;
  retentionDays: number;
  cloud: {
    enabled: boolean;
    productIdentification: string;
    versionNo: string;
    serviceCode: string;
    propertyCode: string;
  };
  destination: {
    brokerUrl: string;
    gatewayId: string;
    clientId: string;
  } | null;
  updatedAt: string;
  updatedBy: string;
}

export interface AlertEvent {
  id: string;
  incidentId: string;
  kind: string;
  source: string;
  phase: 'triggered' | 'recovered' | 'test';
  message: string;
  occurredAt: string;
  delivery: 'local' | 'pending' | 'published';
  attempts: number;
  lastError: string;
  publishedAt: string | null;
}

export interface AlertEventsView {
  items: AlertEvent[];
  nextCursor: number | null;
  pending: number;
  active: number;
  queueFull: boolean;
  lastSampleAt: string | null;
  samplingError: string;
}

export const alertsApi = {
  config: () => request<AlertConfig>('/api/system/alerts/config'),
  save: (config: AlertConfig) => request<AlertConfig>('/api/system/alerts/config', {
    method: 'PUT',
    body: JSON.stringify(config),
  }),
  events: (before?: number) => request<AlertEventsView>(
    `/api/system/alerts/events?limit=50${before === undefined ? '' : `&before=${before}`}`,
  ),
  /** 顶栏只要活动告警数，取一条事件即可拿到汇总字段 */
  summary: () => request<AlertEventsView>('/api/system/alerts/events?limit=1'),
  test: () => request<AlertEvent>('/api/system/alerts/test', { method: 'POST', body: '{}' }),
};
