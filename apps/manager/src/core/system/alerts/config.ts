import { AlertError, type AlertConfig } from './types.ts';

function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
export function validateAlertConfig(input: unknown, previous: AlertConfig): AlertConfig {
  if (!object(input)) throw new AlertError('告警设置必须是对象');
  const keys = new Set(Object.keys(previous));
  if (Object.keys(input).some(key => !keys.has(key))) throw new AlertError('告警设置包含未知字段');
  if (!Number.isSafeInteger(input.revision) || input.revision !== previous.revision) throw new AlertError('设置已被其他管理员修改，请刷新后重新保存', 409);
  const next = { ...previous, ...input } as AlertConfig;
  if (typeof next.enabled !== 'boolean') throw new AlertError('告警启用状态必须是布尔值');
  const limits = [
    ['debounceSec', '持续时间', 5, 3600], ['recoverySec', '恢复确认时间', 5, 3600],
    ['cloudOfflineSec', '云断开持续时间', 10, 86400], ['spoolPercent', '缓存阈值', 10, 100],
    ['diskPercent', '磁盘阈值', 50, 99], ['restartCount', '重启次数', 1, 100],
    ['restartWindowSec', '重启观察窗口', 60, 86400], ['certificateDays', '证书提醒天数', 1, 365],
    ['retentionDays', '事件保留天数', 1, 365],
  ] as const;
  for (const [key, label, min, max] of limits) if (!Number.isInteger(next[key]) || next[key] < min || next[key] > max) throw new AlertError(`${label}应为 ${min}—${max} 之间的整数`);
  if (!object(input.cloud) || Object.keys(input.cloud).some(key => !['enabled', 'productIdentification', 'versionNo', 'serviceCode', 'propertyCode'].includes(key))) throw new AlertError('云端映射包含未知字段或格式不正确');
  const cloud = input.cloud;
  if (typeof cloud.enabled !== 'boolean') throw new AlertError('云端联动状态必须是布尔值');
  for (const key of ['productIdentification', 'versionNo', 'serviceCode', 'propertyCode']) {
    if (typeof cloud[key] !== 'string' || cloud[key].length > 128 || cloud.enabled && !/^[A-Za-z0-9_.:-]+$/.test(cloud[key])) throw new AlertError('请填写正确的产品、版本、服务和属性编码');
  }
  // Identity and author fields are server-owned, never accepted from an administrator payload.
  return { ...next, destination: previous.destination, updatedAt: previous.updatedAt, updatedBy: previous.updatedBy,
    cloud: { enabled: cloud.enabled, productIdentification: cloud.productIdentification as string, versionNo: cloud.versionNo as string, serviceCode: cloud.serviceCode as string, propertyCode: cloud.propertyCode as string } };
}
