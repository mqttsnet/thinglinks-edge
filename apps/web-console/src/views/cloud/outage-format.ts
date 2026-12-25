/**
 * 断网记录与补传进度的展示格式化。
 *
 * 抽成纯函数是因为这里全是**容易算错又不会报错**的东西：秒转成人读的时长、
 * 「补传中」和「已完成」的措辞、eta 没有时该说什么。算错了界面照常渲染，
 * 只是显示的内容是错的 —— 正是该被单测钉住的那类逻辑。
 */
import type { OutageRecord, ReplayProgress } from '../../api/types.ts';
import { t, type Key, serverText } from '../../i18n/index.ts';

/** 秒转人读时长。**不省略单位**：现场看「3」不知道是 3 秒还是 3 分钟 */
export function humanDuration(sec: number | null): string {
  if (sec === null) return '—';
  if (sec < 60) return t('cloud.duration.seconds', { s: sec });
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s === 0 ? t('cloud.duration.minutes', { m }) : t('cloud.duration.minutesSeconds', { m, s });
  }
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return m === 0 ? t('cloud.duration.hours', { h }) : t('cloud.duration.hoursMinutes', { h, m });
}

export interface OutageView {
  text: string;
  tone: 'success' | 'warning' | 'error' | 'default';
}

/**
 * 一条断网记录的一句话结论。
 *
 * `dropped > 0` 一律标红并**排在最前** —— 丢数据是这张表里唯一
 * 需要人立刻处理的事，压在时长后面会被略过。
 */
export function summarizeOutage(o: OutageRecord): OutageView {
  if (o.dropped > 0) {
    return {
      text: t('cloud.outage.dropped', { dropped: o.dropped, duration: humanDuration(o.outageSec) }),
      tone: 'error',
    };
  }
  if (o.status === 'ongoing') {
    return { text: t('cloud.outage.ongoing', { peak: o.peakPending }), tone: 'error' };
  }
  if (o.status === 'restoring') {
    return { text: t('cloud.outage.restoring', { peak: o.peakPending }), tone: 'warning' };
  }
  return {
    text: t('cloud.outage.done', {
      outage: humanDuration(o.outageSec), recovery: humanDuration(o.recoverySec), replayed: o.replayed,
    }),
    tone: 'success',
  };
}

const REPLAY_REASONS: Record<string, Key> = {
  'nothing-pending': 'cloud.replay.reasons.nothing-pending',
  'link-down': 'cloud.replay.reasons.link-down',
  'no-samples': 'cloud.replay.reasons.no-samples',
  'zero-rate': 'cloud.replay.reasons.zero-rate',
};

/**
 * 没有 eta 的原因，按服务端原因码翻译成当前语言。
 *
 * 存储错误的具体内容、不认识的原因码、旧版 Manager（不带原因码）都照原样转述 ——
 * 宁可显示原文，也不把具体原因换成笼统的说法。
 */
export function replayReason(r: Pick<ReplayProgress, 'reason' | 'reasonCode'>): string {
  const code = r.reasonCode;
  if (code && Object.hasOwn(REPLAY_REASONS, code)) return t(REPLAY_REASONS[code]!);
  return serverText(r.reason);
}

/**
 * 补传进度的一句话。
 *
 * 没有 eta 时**说出具体原因**，不要替换成「计算中」之类的模糊措辞 ——
 * 「链路未恢复」和「还没有补传样本」对现场是完全不同的两件事。
 */
export function summarizeReplay(r: ReplayProgress | null): string {
  if (!r) return t('cloud.replay.unavailable');
  if (r.pending === 0) return t('cloud.replay.nothingPending');
  if (r.etaSec === null) return t('cloud.replay.pendingReason', { pending: r.pending, reason: replayReason(r) });
  return t('cloud.replay.pendingEta', { pending: r.pending, rate: String(r.ratePerSec), eta: humanDuration(r.etaSec) });
}
