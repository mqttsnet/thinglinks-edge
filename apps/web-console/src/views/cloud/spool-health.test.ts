import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ReplayProgress, SpoolMetrics } from '../../api/types.ts';
import { describeCorruption, describeSpoolCapacity, summarizeSpoolReplay } from './spool-health.ts';

const healthy: SpoolMetrics = {
  pending: 5, bytes: 100, maxBytes: 100, usagePercent: 100, full: true,
  policy: 'drop-oldest', segments: 2, droppedOldest: 0, droppedNewest: 0,
  rejected: 0, replayed: 1,
};
const damaged: SpoolMetrics = {
  ...healthy,
  corruption: { segment: 7, offset: 132, reason: 'crc-mismatch', segmentBytes: 256,
    detectedAt: '2026-10-11T02:30:00.000Z' },
};
const progress: ReplayProgress = {
  pending: 5, ratePerSec: 1, etaSec: 5, running: true, reason: '',
};

test('损坏保护覆盖写满策略提示，不能声称正在丢弃原文件', () => {
  for (const policy of ['drop-oldest', 'drop-newest', 'stop-accepting']) {
    const description = describeSpoolCapacity({ ...damaged, policy });
    assert.match(description, /保护/);
    assert.match(description, /拒绝新写入/);
    assert.doesNotMatch(description, /按.*丢弃|正在丢弃/);
  }
});

test('正常缓存按实际策略说明后续写入，兼容旧响应没有损坏字段', () => {
  assert.match(describeSpoolCapacity(healthy), /最旧/);
  assert.match(describeSpoolCapacity({ ...healthy, policy: 'drop-newest' }), /最新/);
  assert.match(describeSpoolCapacity({ ...healthy, policy: 'stop-accepting' }), /拒绝/);
  assert.equal(describeSpoolCapacity({ ...healthy, full: false }), '');
  assert.equal(describeCorruption(undefined), null);
  assert.equal(summarizeSpoolReplay(healthy, progress), '待补传 5 条 · 1 条/秒 · 预计还需 5 秒');
});

test('损坏后的旧速率和 ETA 不再展示，零条也不能暗示补传完成', () => {
  for (const pending of [0, 5]) {
    const text = summarizeSpoolReplay({ ...damaged, pending }, { ...progress, pending });
    assert.match(text, /损坏|受阻/);
    assert.doesNotMatch(text, /预计|条\/秒|没有待补传|完成/);
  }
});

test('损坏详情提供可定位文件和字节位置，未知原因保留服务端原因码', () => {
  assert.deepEqual(describeCorruption(damaged.corruption), {
    fileName: '00000007.seg', offset: 132, reason: '校验不一致', segmentBytes: 256,
    detectedAt: '2026-10-11T02:30:00.000Z',
  });
  assert.equal(describeCorruption({ ...damaged.corruption!, reason: 'future-reason' })?.reason, 'future-reason');
  assert.equal(describeCorruption({ ...damaged.corruption!, reason: 'truncated-payload' })?.reason, '记录内容不完整');
});
