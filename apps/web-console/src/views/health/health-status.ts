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
