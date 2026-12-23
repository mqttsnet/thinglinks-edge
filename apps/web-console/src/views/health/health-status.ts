import type { InstanceHealth } from '../../api/types.ts';
import { t, type Key } from '../../i18n/index.ts';

const unavailable = new Map<string, Key>([
  ['exited', 'health.uptime.stopped'],
  ['created', 'health.uptime.notStarted'],
  ['paused', 'health.uptime.paused'],
  ['restarting', 'health.uptime.restarting'],
  ['missing', 'health.uptime.unavailable'],
  ['dead', 'health.uptime.unavailable'],
  ['removing', 'health.uptime.removing'],
]);

export function instanceUptimeLabel(instance: Pick<InstanceHealth, 'container'>, now = Date.now()): string {
  if (!instance.container.running) return t(unavailable.get(instance.container.state) ?? 'health.uptime.notRunning');
  const startedAt = instance.container.startedAt;
  if (!startedAt) return t('health.uptime.unknown');
  const ms = now - new Date(startedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return t('health.uptime.unknown');
  const min = Math.floor(ms / 60_000);
  if (min < 60) return t('health.uptime.minutes', { min });
  const hours = Math.floor(min / 60);
  if (hours < 24) return t('health.uptime.hours', { hours, min: min % 60 });
  return t('health.uptime.days', { days: Math.floor(hours / 24), hours: hours % 24 });
}

/** 业务层的「采集设备」一行。实例没在运行时后端不给这一项，页面也就不显示 */
export function acquisitionLabel(a: NonNullable<InstanceHealth['acquisition']>): string {
  if (a.devices === 0) return t('health.layer.devicesNone');
  return a.failing > 0
    ? t('health.layer.devicesFailing', { failing: a.failing, count: a.devices })
    : t('health.layer.devicesOk', { count: a.devices });
}

export function failingDevicesLabel(a: NonNullable<InstanceHealth['acquisition']>): string {
  const listed = a.failingDevices.join(t('common.listSeparator'));
  return t('health.layer.failingDevices', {
    names: a.failing > a.failingDevices.length ? t('health.layer.failingMore', { names: listed, count: a.failing }) : listed,
  });
}
