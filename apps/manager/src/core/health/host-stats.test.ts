import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diskUsageFromStatfs } from './host-stats.ts';

const unknown = { diskTotalGb: null, diskUsedGb: null, diskPercent: null };

test('statfs fundamental block size matches Docker bind mount capacity despite larger I/O blocks', () => {
  assert.deepEqual(diskUsageFromStatfs({ bsize: 1048576, frsize: 4096, blocks: 120699413, bavail: 25557995 }), {
    diskTotalGb: 460.4, diskUsedGb: 362.9, diskPercent: 78.8,
  });
});

test('fundamental block size is authoritative in either direction and supports bigint counters', () => {
  assert.deepEqual(diskUsageFromStatfs({ bsize: 512, frsize: 4096, blocks: 262144, bavail: 65536 }), {
    diskTotalGb: 1, diskUsedGb: 0.8, diskPercent: 75,
  });
  assert.deepEqual(diskUsageFromStatfs({ bsize: 65536n, frsize: 4096n, blocks: 262144n, bavail: 0n }), {
    diskTotalGb: 1, diskUsedGb: 1, diskPercent: 100,
  });
});

test('older Node without frsize and unusable frsize fall back to a valid block size', () => {
  const legacy = { bsize: 4096, blocks: 262144, bavail: 131072 };
  for (const dimensions of [legacy, { ...legacy, frsize: 0 }, { ...legacy, frsize: NaN }, { ...legacy, frsize: -1 }]) {
    assert.deepEqual(diskUsageFromStatfs(dimensions), { diskTotalGb: 1, diskUsedGb: 0.5, diskPercent: 50 });
  }
});

test('unknown or invalid capacity stays unknown instead of negative, infinite or zero usage', () => {
  const dimensions = { bsize: 4096, blocks: 262144, bavail: 131072 };
  for (const invalid of [
    { ...dimensions, bsize: 0 }, { ...dimensions, bsize: Infinity },
    { ...dimensions, blocks: 0 }, { ...dimensions, blocks: -1 }, { ...dimensions, blocks: NaN },
    { ...dimensions, bavail: -1 }, { ...dimensions, bavail: Infinity }, { ...dimensions, bavail: 262145 },
  ]) assert.deepEqual(diskUsageFromStatfs(invalid), unknown);
  assert.deepEqual(diskUsageFromStatfs({ ...dimensions, bavail: dimensions.blocks }), {
    diskTotalGb: 1, diskUsedGb: 0, diskPercent: 0,
  });
});
