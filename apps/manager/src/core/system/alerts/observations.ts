import type { AlertConfig, AlertSample } from './types.ts';
import type { AlertsRepository, Observation } from './repository.ts';

/** Converts readings to stable incident identities. Unknown inputs never imply recovery. */
export function observations(sample: AlertSample, config: AlertConfig, repo: AlertsRepository, now: number): Observation[] {
  const results: Observation[] = [];
  const add = (key: string, kind: Observation['kind'], source: string, bad: boolean | null, message: string, delayMs = config.debounceSec * 1000) => results.push({ key, kind, source, bad, message, delayMs });
  const percent = (key: string, value: number | undefined | null, threshold: number): boolean | null => value === null || value === undefined || !Number.isFinite(value) ? null : value >= threshold - (repo.active(key) ? 5 : 0);
  add('cloud', 'cloud-offline', 'cloud', sample.cloud?.configured ? !sample.cloud.online : null, sample.cloud?.online ? '云连接已恢复' : '云连接持续断开，数据将依照缓存策略处理', config.cloudOfflineSec * 1000);
  const spoolBad = percent('spool-high', sample.spool?.usagePercent, config.spoolPercent);
  add('spool-high', 'spool-high', 'spool', spoolBad, spoolBad ? '断网缓存占用达到告警阈值' : '断网缓存占用已降到恢复阈值');
  add('spool-write', 'spool-write', 'spool', sample.spool?.writeError ?? null, sample.spool?.writeError ? '断网缓存写盘异常，请检查可用空间和存储状态' : '断网缓存写盘已恢复');
  const diskBad = percent('disk', sample.diskPercent, config.diskPercent);
  add('disk', 'disk-high', 'data-volume', diskBad, diskBad ? '数据目录所在磁盘占用达到告警阈值' : '数据目录所在磁盘占用已降到恢复阈值');
  for (const instance of sample.instances ?? []) {
    if (!Number.isSafeInteger(instance.restartCount) || instance.restartCount < 0) continue;
    const count = repo.restartCount(instance.id, instance.restartCount, config.restartWindowSec * 1000, now, instance.containerId);
    const bad = count >= config.restartCount;
    add(`instance:${instance.id}`, 'instance-restarts', instance.id, bad, bad ? '实例在观察窗口内多次异常重启' : '实例重启频率已恢复正常');
  }
  for (const certificate of sample.certificates ?? []) {
    const bad = Number.isFinite(certificate.expiresAtMs) ? certificate.expiresAtMs - now <= config.certificateDays * 86400_000 : null;
    add(`certificate:${certificate.id}`, 'certificate-expiry', certificate.id, bad, bad ? '已配置的云连接 CA 或客户端证书即将到期或已过期' : '已配置的证书有效期已恢复正常');
  }
  return results;
}
