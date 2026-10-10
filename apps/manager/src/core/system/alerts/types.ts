export interface AlertDestination { brokerUrl: string; gatewayId: string; clientId: string }
export interface AlertCloudConfig {
  enabled: boolean;
  productIdentification: string;
  versionNo: string;
  serviceCode: string;
  propertyCode: string;
}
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
  cloud: AlertCloudConfig;
  destination: AlertDestination | null;
  updatedAt: string;
  updatedBy: string;
}
export const DEFAULT_ALERT_CONFIG: AlertConfig = {
  revision: 0, enabled: true, debounceSec: 30, recoverySec: 30, cloudOfflineSec: 120,
  spoolPercent: 80, diskPercent: 90, restartCount: 3, restartWindowSec: 600,
  certificateDays: 30, retentionDays: 30,
  cloud: { enabled: false, productIdentification: '', versionNo: '', serviceCode: '', propertyCode: '' },
  destination: null, updatedAt: '', updatedBy: '',
};
/** null means measurement is unavailable, never healthy. Certificate list is configured local CA/client certificates only. */
export interface AlertSample {
  cloud: { configured: boolean; online: boolean; gatewayId: string } | null;
  spool: { usagePercent: number | null; writeError: boolean | null } | null;
  diskPercent: number | null;
  instances: { id: string; containerId?: string; restartCount: number; running: boolean }[] | null;
  certificates: { id: string; expiresAtMs: number }[] | null;
}
export type AlertKind = 'cloud-offline' | 'spool-high' | 'spool-write' | 'disk-high' | 'instance-restarts' | 'certificate-expiry' | 'test';
export interface AlertEvent {
  id: string;
  incidentId: string;
  kind: AlertKind;
  source: string;
  phase: 'triggered' | 'recovered' | 'test';
  message: string;
  occurredAt: string;
  delivery: 'local' | 'pending' | 'published';
  attempts: number;
  lastError: string;
  publishedAt: string | null;
}
export interface AlertCloudTarget { mapping: AlertCloudConfig; destination: AlertDestination }
export interface AlertCloudPort {
  validate(config: AlertCloudConfig): Promise<AlertDestination>;
  publish(event: AlertEvent, target: AlertCloudTarget): Promise<void>;
}
export interface AlertsDependencies {
  sample(): Promise<AlertSample>;
  cloud?: AlertCloudPort;
  now?: () => number;
  intervalMs?: number;
  maxEvents?: number;
}
export class AlertError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) { super(message); this.name = 'AlertError'; this.statusCode = statusCode; }
}
