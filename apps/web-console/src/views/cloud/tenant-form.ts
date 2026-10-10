import type { CloudTenantView } from '../../api/types.ts';

const MAX_TENANT_ID = '9223372036854775807';

/** 使用十进制字符串比较，避免 Number 舍入平台的 64 位标识。 */
export function validateTenantId(value: string): string {
  const id = value.trim();
  if (!id) return '请填写平台租户 ID';
  if (!/^[1-9]\d*$/.test(id) || id.length > MAX_TENANT_ID.length
    || (id.length === MAX_TENANT_ID.length && id > MAX_TENANT_ID)) {
    return `租户 ID 必须为 1 至 ${MAX_TENANT_ID} 的整数，不含前导零`;
  }
  return '';
}

/** 轮询只同步已固定的归属；尚未绑定时保留用户正在输入的草稿。 */
export function tenantIdForForm(current: string, tenant: CloudTenantView): string {
  return tenant.bound && tenant.tenantId !== null ? tenant.tenantId : current;
}

export function validateTenantForm(tenant: CloudTenantView | null, tenantId: string, clientId: string) {
  const id = tenantId.trim();
  let bindingError = '';
  if (!tenant) bindingError = '尚未读取平台租户归属，请刷新后重试';
  else if (tenant.source === 'unresolved') {
    bindingError = '无法确认旧数据的租户归属，已暂停云连接。请联系管理员核查原接入身份，不能重新绑定到其他租户。';
  }
  let tenantError = validateTenantId(id);
  if (tenant?.bound && tenant.tenantId !== id) tenantError = `此 Edge 已固定绑定租户 ${tenant.tenantId}`;
  let clientIdError = '';
  const client = clientId.trim();
  if (!/^[^\s@]+@[^\s@]+$/.test(client)) clientIdError = '请从平台复制完整 clientId（接入 ID@租户 ID）';
  else if (!tenantError && client.slice(client.lastIndexOf('@') + 1) !== id) {
    clientIdError = `clientId 的租户后缀必须与平台租户 ID ${id} 一致，请核对云端设备归属`;
  }
  return { tenantError, clientIdError, bindingError };
}
