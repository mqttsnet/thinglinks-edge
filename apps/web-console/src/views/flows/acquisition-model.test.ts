import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canApplyAcquisition } from './acquisition-model.ts';
import type { AcquisitionPreview } from '../../api/acquisition-api.ts';
test('仅当前采集和操作的已核验预览可以提交，旧响应或未知组件不能放行', () => {
  const preview = { revision: 'r1', deploymentId: 'a', action: 'update', deployable: true,
    compat: { ok: true, checked: true, missing: [] }, dependencyIssues: [] } as unknown as AcquisitionPreview;
  assert.equal(canApplyAcquisition(preview, 'a', 'update'), true);
  for (const value of [null, { ...preview, revision: '' }, { ...preview, dependencyIssues: ['conflict'] },
    { ...preview, compat: { ...preview.compat, checked: false } }]) assert.equal(canApplyAcquisition(value, 'a', 'update'), false);
  assert.equal(canApplyAcquisition(preview, 'b', 'update'), false);
  assert.equal(canApplyAcquisition(preview, 'a', 'rollback'), false);
});
