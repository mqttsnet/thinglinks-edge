import type { DashboardInstances, DashboardSection } from '../../api/dashboard-types.ts';
import { formatTime, t } from '../../i18n/index.ts';
import { parseServerTime } from '../../i18n/core.ts';

export function available<T>(section: DashboardSection<T> | undefined): T | null {
  return section?.state === 'ok' ? section.data : null;
}
export function sectionNotice(section: DashboardSection<unknown> | undefined): string {
  if (!section) return t('dashboard.section.loading');
  if (section.state === 'forbidden') return t('dashboard.section.forbidden');
  if (section.state === 'unavailable') return section.error || t('dashboard.section.unavailable');
  if (section.data === null) return t('dashboard.section.noSamples');
  return '';
}
export function percent(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${Number(value.toFixed(1))}%` : t('common.unknown');
}
export function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KiB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  return `${(value / 1024 ** 3).toFixed(1)} GiB`;
}
export function time(value: string | null | undefined): string {
  if (!value) return t('dashboard.noRecord');
  return parseServerTime(value) ? formatTime(value) : t('common.unknownTime');
}
export function duration(sec: number): string {
  if (sec < 60) return t('dashboard.duration.underMinute');
  if (sec < 3600) return t('dashboard.duration.minutes', { m: Math.floor(sec / 60) });
  if (sec < 86400) return t('dashboard.duration.hoursMinutes', { h: Math.floor(sec / 3600), m: Math.floor(sec % 3600 / 60) });
  return t('dashboard.duration.daysHours', { d: Math.floor(sec / 86400), h: Math.floor(sec % 86400 / 3600) });
}
export function healthLabel(value: DashboardInstances['items'][number]['health']): string {
  return t(`dashboard.health.${value}`);
}
const order = { down: 0, degraded: 1, unknown: 2, stopped: 3, healthy: 4 };
export function orderedInstances(items: DashboardInstances['items']) {
  return [...items].sort((a, b) => order[a.health] - order[b.health]);
}
