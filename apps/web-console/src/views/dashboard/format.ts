import type { DashboardInstances, DashboardSection } from '../../api/dashboard-types.ts';

export function available<T>(section: DashboardSection<T> | undefined): T | null {
  return section?.state === 'ok' ? section.data : null;
}
export function sectionNotice(section: DashboardSection<unknown> | undefined): string {
  if (!section) return '正在读取';
  if (section.state === 'forbidden') return '仅管理员可见';
  if (section.state === 'unavailable') return section.error || '暂时无法读取，点击刷新重试';
  if (section.data === null) return '尚无采样数据';
  return '';
}
export function percent(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${Number(value.toFixed(1))}%` : '未知';
}
export function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KiB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  return `${(value / 1024 ** 3).toFixed(1)} GiB`;
}
export function time(value: string | null | undefined): string {
  if (!value) return '尚无记录';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : '时间未知';
}
export function duration(sec: number): string {
  if (sec < 60) return '不到 1 分钟';
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} 小时 ${Math.floor(sec % 3600 / 60)} 分钟`;
  return `${Math.floor(sec / 86400)} 天 ${Math.floor(sec % 86400 / 3600)} 小时`;
}
export function healthLabel(value: DashboardInstances['items'][number]['health']): string {
  return { healthy: '正常', degraded: '降级', down: '异常', unknown: '待确认', stopped: '已停止' }[value];
}
const order = { down: 0, degraded: 1, unknown: 2, stopped: 3, healthy: 4 };
export function orderedInstances(items: DashboardInstances['items']) {
  return [...items].sort((a, b) => order[a.health] - order[b.health]);
}
