import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupProgress, backupRunning, backupStateLabel } from './backup-view-model.ts';
test('only verified completion is 100 percent; working progress is bounded and missing size stays indeterminate', () => {
  assert.equal(backupProgress({ state: 'archiving', bytes: 120, estimatedBytes: 100 }), 95);
  assert.equal(backupProgress({ state: 'archiving', bytes: 10 }), null);
  assert.equal(backupProgress({ state: 'verifying', bytes: 100 }), 95);
  assert.equal(backupProgress({ state: 'ready', bytes: 100 }), 100);
  assert.equal(backupRunning('failed'), false); assert.equal(backupRunning('snapshot'), true);
  assert.equal(backupStateLabel('failed'), '备份失败');
});
