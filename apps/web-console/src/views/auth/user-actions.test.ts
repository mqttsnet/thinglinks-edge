import test from 'node:test';
import assert from 'node:assert/strict';
import { canResetTwoFactor } from './user-actions.ts';

test('只对已开启两步验证的其他用户提供重置', () => {
  assert.equal(canResetTwoFactor({ username: 'ops', totpEnabled: true }, 'admin'), true);
  assert.equal(canResetTwoFactor({ username: 'ops', totpEnabled: false }, 'admin'), false);
});

test('自己的两步验证走设置页（要口令和验证码），这里不给入口', () => {
  assert.equal(canResetTwoFactor({ username: 'admin', totpEnabled: true }, 'admin'), false);
});

test('旧版 Manager 不返回状态时不显示，免得对没开的人误操作', () => {
  assert.equal(canResetTwoFactor({ username: 'ops' }, 'admin'), false);
});
