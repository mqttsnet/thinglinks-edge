/** 诊断测试用的事实快照构造器：默认是一台一切正常的网关，场景只改需要改的地方 */
import type { InstanceHealth } from '../health/probes.ts';
import type { DiagnosisFacts, InstanceFacts } from './facts.ts';

export const NOW = Date.parse('2026-12-10T08:00:00Z');
export const ago = (ms: number) => new Date(NOW - ms).toISOString();
export const MIN = 60_000;

/** 一行 Node-RED 日志 */
export const nr = (level: 'info' | 'warn' | 'error', message: string) => `10 Dec 07:59:00 - [${level}] ${message}`;

/** 一次正常启动的日志 */
/** 照真实实例日志：网络保护先打印等待行，确认隔离后才拉起 Node-RED */
export const bootLog = () => [
  '[network-guard] waiting for verified network isolation',
  nr('info', ''), 'Welcome to Node-RED', '===================', nr('info', 'Node-RED version: v5.0.7'),
  nr('info', 'Settings file  : /data/settings.js'), nr('info', 'Starting flows'), nr('info', 'Started flows'),
];

export function health(over: { container?: Partial<InstanceHealth['container']>; app?: Partial<InstanceHealth['app']>; flow?: Partial<InstanceHealth['flow']> } = {}): InstanceHealth {
  const container = { state: 'running', running: true, restartCount: 0, startedAt: ago(3 * 24 * 60 * MIN), cpuPercent: 2, memUsedMb: 120, memLimitMb: 512, ...over.container };
  const app = { ok: true, status: 200, latencyMs: 12, ...over.app };
  const flow = { started: true, recentErrors: 0, lastError: null, ...over.flow };
  return { id: 'x', container, app, flow, verdict: !container.running || !app.ok ? 'down' : flow.started ? 'healthy' : 'degraded' };
}

export function instance(id: string, over: Partial<InstanceFacts> & { health?: InstanceHealth | null } = {}): InstanceFacts {
  const log = over.log === undefined ? bootLog() : over.log;
  return {
    id, name: id, imageTag: '5.0.7', memLimitMb: 512, state: 'running', running: true,
    health: health(), logComplete: log !== null && log.length < 500,
    devices: { total: 3, offline: [], unknown: 0 }, migration: null,
    ...over, log,
  };
}

export function facts(over: Partial<DiagnosisFacts> = {}): DiagnosisFacts {
  return {
    now: NOW,
    proxy: { configured: false, missingNoProxy: [] },
    host: { memPercent: 41, diskPercent: 38, diskFreeGb: 120 },
    clock: { offsetMs: 120, server: 'ntp.local' },
    cloud: { configured: true, state: 'online', lastError: '', lastErrorAt: null, connectedAt: ago(60 * MIN), secure: true, rejectUnauthorized: true },
    spool: { usagePercent: 0, full: false, policy: 'drop-oldest', dropped: 0, rejected: 0, writeError: '', corrupt: null },
    activeAlerts: [],
    identityConflicts: [],
    instances: [instance('line-a'), instance('line-b')],
    ...over,
  };
}

/** 云链路断开并带某个错误 */
export const cloudDown = (lastError: string): DiagnosisFacts['cloud'] => ({
  configured: true, state: 'connecting', lastError, lastErrorAt: ago(MIN), connectedAt: null, secure: true, rejectUnauthorized: true,
});
