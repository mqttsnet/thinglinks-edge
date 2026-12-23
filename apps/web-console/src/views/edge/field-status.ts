import type { FieldDeviceRecord, Instance } from '../../api/types.ts';
import { t, type Key } from '../../i18n/index.ts';

export interface FieldDeviceStatus {
  online: boolean;
  label: string;
  instanceUnavailable: boolean;
}

const unavailableInstanceLabels = new Map<string, Key>([
  ['exited', 'field.status.exited'],
  ['created', 'field.status.created'],
  ['paused', 'field.status.paused'],
  ['restarting', 'field.status.restarting'],
  ['missing', 'field.status.unavailable'],
  ['dead', 'field.status.unavailable'],
  ['removing', 'field.status.removing'],
]);

/** 只用明确的实例状态覆盖展示；不更改台账，也不从 lastSeen 推算超时。 */
export function fieldDeviceStatus(
  device: Pick<FieldDeviceRecord, 'online' | 'presenceState'>,
  instance?: Pick<Instance, 'state' | 'running'>,
): FieldDeviceStatus {
  const labelKey = instance?.running === false ? unavailableInstanceLabels.get(instance.state) : undefined;
  if (labelKey) return { online: false, label: t(labelKey), instanceUnavailable: true };
  if (device.presenceState === 'unknown') return { online: false, label: t('field.status.awaiting'), instanceUnavailable: false };
  if (device.presenceState) {
    const online = device.presenceState === 'online';
    return { online, label: t(online ? 'field.status.online' : 'field.status.offline'), instanceUnavailable: false };
  }
  return { online: device.online, label: t(device.online ? 'field.status.online' : 'field.status.offline'), instanceUnavailable: false };
}

const FAILURE_KINDS = [
  'refused', 'unreachable', 'dns', 'disconnected', 'timeout', 'auth', 's7-access', 'opcua-cert',
  'modbus-address', 'address', 'device-error', 'response', 'decode', 'other',
] as const;

export interface FieldDeviceFailure {
  /** 列表里的短标签 */
  label: string;
  advice: string;
  /** 设备仍算在线时用警告色 */
  severity: 'error' | 'warning';
  message: string;
  lastAt: string;
}

/** 设备为什么读不到。实例没在运行时原因就是实例本身，不再重复显示最后一次采集错误。 */
export function fieldDeviceFailure(
  device: Pick<FieldDeviceRecord, 'failure'>,
  status: Pick<FieldDeviceStatus, 'online' | 'instanceUnavailable'>,
): FieldDeviceFailure | null {
  const failure = device.failure;
  if (!failure || status.instanceUnavailable) return null;
  const kind = FAILURE_KINDS.find((k) => k === failure.kind) ?? 'other';
  const reason = t(`field.failure.kind.${kind}`);
  return {
    label: status.online ? t('field.failure.online', { reason }) : reason,
    advice: t(`field.failure.advice.${kind}`),
    severity: status.online ? 'warning' : 'error',
    message: failure.message, lastAt: failure.lastAt,
  };
}
