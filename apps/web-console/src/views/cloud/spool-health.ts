import type { ReplayProgress, SpoolCorruption, SpoolMetrics } from '../../api/types.ts';
import { summarizeReplay } from './outage-format.ts';
import { t, type Key, serverText } from '../../i18n/index.ts';

const CORRUPTION_REASONS: Record<string, Key> = {
  'crc-mismatch': 'cloud.corruptionReason.crc-mismatch',
  'invalid-length': 'cloud.corruptionReason.invalid-length',
  'truncated-header': 'cloud.corruptionReason.truncated-header',
  'truncated-payload': 'cloud.corruptionReason.truncated-payload',
  'unexpected-eof': 'cloud.corruptionReason.unexpected-eof',
  'invalid-json': 'cloud.corruptionReason.invalid-json',
};

export function describeCorruption(corruption: SpoolCorruption | null | undefined) {
  if (!corruption) return null;
  const reasonKey = CORRUPTION_REASONS[corruption.reason];
  return {
    fileName: `${String(corruption.segment).padStart(8, '0')}.seg`,
    offset: corruption.offset,
    reason: reasonKey ? t(reasonKey) : serverText(corruption.reason),
    segmentBytes: corruption.segmentBytes,
    detectedAt: corruption.detectedAt,
  };
}

/** Protection overrides every overflow policy; historical drop counters remain separate. */
export function describeSpoolCapacity(spool: SpoolMetrics): string {
  if (!spool.full) return '';
  if (spool.corruption) return t('cloud.capacity.corrupted');
  if (spool.policy === 'drop-oldest') return t('cloud.capacity.dropOldest');
  if (spool.policy === 'drop-newest') return t('cloud.capacity.dropNewest');
  return t('cloud.capacity.reject');
}

/** A previous healthy sample must never suggest damaged backlog has a completion ETA. */
export function summarizeSpoolReplay(spool: SpoolMetrics, replay: ReplayProgress | null): string {
  if (spool.corruption) return t('cloud.replay.corrupted', { pending: spool.pending });
  return summarizeReplay(replay);
}
