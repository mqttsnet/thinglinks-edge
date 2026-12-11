import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CloudTenantView } from '../../api/types.ts';
import { tenantIdForForm, validateTenantForm, validateTenantId } from './tenant-form.ts';

const unconfigured: CloudTenantView = { tenantId: null, bound: false, source: 'unconfigured' };
const bound: CloudTenantView = { tenantId: '42', bound: true, source: 'manual' };

test('新安装不代填默认租户，必须由用户填写', () => {
  assert.equal(tenantIdForForm('', unconfigured), '');
  assert.match(validateTenantForm(unconfigured, '', 'device@1').tenantError, /填写/);
});

test('租户 ID 保留字符串精度，接受 int64 最大值和非数字 MQTT 接入 ID', () => {
  const tenantId = '9223372036854775807';
  assert.equal(validateTenantId(tenantId), '');
  assert.deepEqual(validateTenantForm(unconfigured, tenantId, `edge-gateway@${tenantId}`), {
    tenantError: '', clientIdError: '', bindingError: '',
  });
});

test('非法租户 ID 不允许小数、符号、科学计数、前导零或越界', () => {
  for (const value of ['0', '-1', '+1', '01', '1.1', '1e3', '9223372036854775808', '999999999999999999999']) {
    assert.notEqual(validateTenantId(value), '', value);
  }
  assert.equal(validateTenantId(' 42 '), '', '允许用户粘贴时附带空格，提交前 trim');
});

test('MQTT clientId 必须含同一租户后缀，不能自动改写到所填租户', () => {
  for (const value of ['device@43', 'device@042', 'device@42@42', 'device', 'dev ice@42', '@42']) {
    assert.notEqual(validateTenantForm(bound, '42', value).clientIdError, '', value);
  }
  assert.equal(validateTenantForm(bound, '42', 'custom-device-id@42').clientIdError, '');
});

test('已绑定租户不能通过编辑草稿切换，清除连接后也从归属回填', () => {
  assert.match(validateTenantForm(bound, '43', 'device@43').tenantError, /固定绑定/);
  assert.equal(tenantIdForForm('', bound), '42');
  assert.equal(tenantIdForForm('43', bound), '42');
  assert.equal(tenantIdForForm('52', unconfigured), '52', '轮询不能覆盖未保存输入');
});

test('迁移归属可展示；未知或无法确认的旧归属不能手动重新认领', () => {
  const legacy: CloudTenantView = { ...bound, source: 'legacy' };
  assert.equal(tenantIdForForm('', legacy), '42');
  assert.equal(validateTenantForm(legacy, '42', 'device@42').bindingError, '');
  const unresolved: CloudTenantView = { tenantId: null, bound: false, source: 'unresolved' };
  assert.match(validateTenantForm(unresolved, '42', 'device@42').bindingError, /无法确认/);
  assert.match(validateTenantForm(null, '42', 'device@42').bindingError, /读取/);
});
