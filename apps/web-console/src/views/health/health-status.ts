import type { InstanceHealth } from '../../api/types.ts';

const unavailable = new Map([
  ['exited', '实例已停止'],
  ['created', '实例未启动'],
  ['paused', '实例已暂停'],
  ['restarting', '实例重启中'],
  ['missing', '实例不可用'],
  ['dead', '实例不可用'],
  ['removing', '实例移除中'],
]);

export function instanceUptimeLabel(instance: Pick<InstanceHealth, 'container'>, now = Date.now()): string {
  if (!instance.container.running) return unavailable.get(instance.container.state) ?? '实例未运行';
  const startedAt = instance.container.startedAt;
  if (!startedAt) return '运行时间待确认';
  const ms = now - new Date(startedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '运行时间待确认';
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `连续运行 ${min} 分钟`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `连续运行 ${hours} 小时 ${min % 60} 分`;
  return `连续运行 ${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}
