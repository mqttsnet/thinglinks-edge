import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identityRows, openConflicts } from './device-identity.ts';
import type { DeviceIdentityOverview } from '../../api/types.ts';

const grant = (instanceId: string) => ({ instanceId, source: 'auto' as const, grantedBy: '', grantedAt: '2026-12-10T00:00:00.000Z' });
const overview: DeviceIdentityOverview = {
  identities: [
    { nodeId: 'z-pump', instances: [grant('line-a')] },
    { nodeId: 'meter', instances: [grant('line-a'), grant('line-b')] },
    { nodeId: 'valve', instances: [grant('line-b')] },
  ],
  conflicts: [
    { nodeId: 'z-pump', instanceId: 'line-c', owners: ['line-a'], use: 'uplink', count: 3, firstAt: '', lastAt: '' },
    { nodeId: 'meter', instanceId: 'line-b', owners: ['line-a'], use: 'uplink', count: 1, firstAt: '', lastAt: '' },
  ],
};

test('已授权的冲突不再显示', () => {
  assert.deepEqual(openConflicts(overview).map(item => `${item.nodeId}/${item.instanceId}`), ['z-pump/line-c']);
});

test('有冲突的排前面，其次多实例共享，其余按编码', () => {
  assert.deepEqual(identityRows(overview).map(row => [row.nodeId, row.conflicted, row.shared]),
    [['z-pump', true, false], ['meter', false, true], ['valve', false, false]]);
});

test('关键字匹配编码或实例', () => {
  assert.deepEqual(identityRows(overview, 'VAL').map(row => row.nodeId), ['valve']);
  assert.deepEqual(identityRows(overview, 'line-b').map(row => row.nodeId), ['meter', 'valve']);
});
