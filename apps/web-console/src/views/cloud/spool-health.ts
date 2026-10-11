import type { ReplayProgress, SpoolCorruption, SpoolMetrics } from '../../api/types.ts';
import { summarizeReplay } from './outage-format.ts';

const CORRUPTION_REASONS: Record<string, string> = {
  'crc-mismatch': '校验不一致',
  'invalid-length': '记录长度异常',
  'truncated-header': '记录头不完整',
  'truncated-payload': '记录内容不完整',
  'unexpected-eof': '文件意外结束',
  'invalid-json': '记录内容无法解析',
};

export function describeCorruption(corruption: SpoolCorruption | null | undefined) {
  if (!corruption) return null;
  return {
    fileName: `${String(corruption.segment).padStart(8, '0')}.seg`,
    offset: corruption.offset,
    reason: CORRUPTION_REASONS[corruption.reason] ?? corruption.reason,
    segmentBytes: corruption.segmentBytes,
    detectedAt: corruption.detectedAt,
  };
}

/** Protection overrides every overflow policy; historical drop counters remain separate. */
export function describeSpoolCapacity(spool: SpoolMetrics): string {
  if (!spool.full) return '';
  if (spool.corruption) {
    return '缓存空间已满。损坏保护期间保留原文件并拒绝新写入，不执行旧数据回收。请先按恢复步骤处理损坏文件。';
  }
  const action = spool.policy === 'drop-oldest' ? '回收最旧缓存'
    : spool.policy === 'drop-newest' ? '丢弃最新数据' : '拒绝新写入';
  return `缓存空间已满，后续写入将${action}。请恢复云链路，或扩大缓存上限。`;
}

/** A previous healthy sample must never suggest damaged backlog has a completion ETA. */
export function summarizeSpoolReplay(spool: SpoolMetrics, replay: ReplayProgress | null): string {
  if (spool.corruption) return `已知待补传 ${spool.pending} 条 · 缓存损坏，补传受阻`;
  return summarizeReplay(replay);
}
