import type { CloudTenantView } from '../../api/types.ts';
import { t } from '../../i18n/index.ts';

const MAX_TENANT_ID = '9223372036854775807';

/** 使用十进制字符串比较，避免 Number 舍入平台的 64 位标识。 */
export function validateTenantId(value: string): string {
  const id = value.trim();
  if (!id) return t('cloud.tenantCheck.required');
  if (!/^[1-9]\d*$/.test(id) || id.length > MAX_TENANT_ID.length
    || (id.length === MAX_TENANT_ID.length && id > MAX_TENANT_ID)) {
    return t('cloud.tenantCheck.invalid', { max: MAX_TENANT_ID });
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
  if (!tenant) bindingError = t('cloud.tenantCheck.notLoaded');
  else if (tenant.source === 'unresolved') {
    bindingError = t('cloud.tenantCheck.unresolved');
  }
  let tenantError = validateTenantId(id);
  if (tenant?.bound && tenant.tenantId !== id) tenantError = t('cloud.tenantCheck.bound', { tenantId: String(tenant.tenantId) });
  let clientIdError = '';
  const client = clientId.trim();
  if (!/^[^\s@]+@[^\s@]+$/.test(client)) clientIdError = t('cloud.tenantCheck.clientIdFormat');
  else if (!tenantError && client.slice(client.lastIndexOf('@') + 1) !== id) {
    clientIdError = t('cloud.tenantCheck.clientIdSuffix', { id });
  }
  return { tenantError, clientIdError, bindingError };
}
