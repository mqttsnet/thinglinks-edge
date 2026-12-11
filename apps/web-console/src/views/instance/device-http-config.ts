import { t } from '../../i18n/index.ts';

export interface DeviceHttpForm {
  id: string; deviceId: string; targetPath: string;
  maxBodyBytes: number | null; rateLimitPerMinute: number | null;
}

export function deviceIngressUrl(bindingId: string, basePath: string, origin: string): string {
  return `${origin}${basePath}/api/device-ingress/${encodeURIComponent(bindingId)}`;
}

export function validateDeviceHttpForm(value: DeviceHttpForm, adminRoot: string): string {
  const identity = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
  if (!identity.test(value.id.trim())) return t('instances.deviceHttp.validation.bindingId');
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$/.test(value.deviceId.trim())) return t('instances.deviceHttp.validation.deviceId');
  const path = value.targetPath.trim();
  if (!path.startsWith(`${adminRoot}api/`) || !/^\/[A-Za-z0-9._~/-]+$/.test(path)
    || path.includes('//') || path.split('/').some(part => part === '.' || part === '..')) return t('instances.deviceHttp.validation.targetPath');
  if (value.maxBodyBytes === null || !Number.isInteger(value.maxBodyBytes) || value.maxBodyBytes < 1024 || value.maxBodyBytes > 8388608) return t('instances.deviceHttp.validation.maxBodyBytes');
  if (value.rateLimitPerMinute === null || !Number.isInteger(value.rateLimitPerMinute) || value.rateLimitPerMinute < 1 || value.rateLimitPerMinute > 6000) return t('instances.deviceHttp.validation.rateLimit');
  return '';
}
