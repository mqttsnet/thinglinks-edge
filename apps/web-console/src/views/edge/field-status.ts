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
