import type { CloudProductModel, TemplateParameter } from '../../api/types.ts';
import { effectiveService, servicePointKey, validServiceCode, MAX_TEMPLATE_SERVICES } from './service-identity.ts';
import { t, type Key } from '../../i18n/index.ts';
export type ModelFieldOption = { label: string; value: string };
export type ModelOptionResolver = (key: string, table?: string, row?: Record<string, unknown>) => ModelFieldOption[];
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const rows = (value: unknown): Record<string, unknown>[] => Array.isArray(value)
  ? value.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item)) : [];
const named = (code: string, name?: string, datatype?: string): ModelFieldOption => ({
  value: code, label: [name && name !== code ? t('templates.cloud.named', { name, code }) : code, datatype].filter(Boolean).join(' · '),
});

/** All suggestions are additive. The configured values are never cleared or replaced. */
export function modelFieldOptions(
  key: string, values: Record<string, unknown>, model: CloudProductModel | null,
  table?: string, row: Record<string, unknown> = {},
): ModelFieldOption[] {
  const services = model?.services ?? [];
  const code = effectiveService(row.serviceCode, values.serviceCode);
  const service = services.find((item) => item.serviceCode === code);
  if (key === 'serviceCode' || table === 'commands' && key === 'targetServiceCode') return services.map((item) => named(item.serviceCode, item.serviceName));
  if (table === 'points' && key === 'property') return (service?.properties ?? []).map((item) => named(item.propertyCode, item.propertyName, item.datatype));
  if (table !== 'commands') return [];
  if (key === 'cmd') return (service?.commands ?? []).map((item) => named(item.commandCode, item.commandName));
  if (key === 'param') return (service?.commands?.find((item) => item.commandCode === row.cmd)?.requests ?? [])
    .map((item) => named(item.parameterCode, item.parameterName, [item.datatype,
      [true, 1, 'true', '1'].includes(item.required ?? '') ? t('common.required') : '',
      item.min !== undefined && item.min !== '' ? t('templates.cloud.min', { value: item.min }) : '',
      item.max !== undefined && item.max !== '' ? t('templates.cloud.max', { value: item.max }) : '',
    ].filter(Boolean).join(' · ')));
  if (key === 'property') {
    const targetCode = effectiveService(row.targetServiceCode, code);
    const target = services.find(item => item.serviceCode === targetCode);
    return [...new Set(rows(values.points).filter(point => effectiveService(point.serviceCode, values.serviceCode) === targetCode)
      .map((point) => text(point.property)).filter(Boolean))]
      .map((property) => named(property, target?.properties?.find((item) => item.propertyCode === property)?.propertyName));
  }
  return [];
}

/** Warnings describe only a comparison with the selected product model, never runtime verification. */
export function mappingIssues(values: Record<string, unknown>, model: CloudProductModel | null): string[] {
  const issues: string[] = [];
  const points = rows(values.points);
  const groups = new Set<string>(), identities = new Set<string>();
  for (const [index, point] of points.entries()) {
    const property = text(point.property), code = effectiveService(point.serviceCode, values.serviceCode);
    const n = index + 1;
    if (!code) { issues.push(t('templates.cloud.issues.pointNoService', { n })); continue; }
    if (!validServiceCode(code)) { issues.push(t('templates.cloud.issues.pointInvalidService', { n })); continue; }
    groups.add(code);
    const identity = servicePointKey(code, property);
    if (property && identities.has(identity)) issues.push(t('templates.cloud.issues.pointDuplicate', { n, service: code, property }));
    identities.add(identity);
    const service = model?.services?.find(item => item.serviceCode === code);
    if (model && !service) issues.push(t('templates.cloud.issues.pointServiceMissing', { n, service: code }));
    else if (model && property && !service?.properties?.some((item) => item.propertyCode === property)) issues.push(t('templates.cloud.issues.pointPropertyMissing', { n, property, service: code }));
  }
  if (values.downlinkEnabled === true) for (const [index, row] of rows(values.commands).entries()) {
    const cmd = text(row.cmd), param = text(row.param), property = text(row.property);
    const code = effectiveService(row.serviceCode, values.serviceCode), targetCode = effectiveService(row.targetServiceCode, code);
    const n = index + 1;
    if (!code) { issues.push(t('templates.cloud.issues.commandNoService', { n })); continue; }
    if (!validServiceCode(code) || !validServiceCode(targetCode)) { issues.push(t('templates.cloud.issues.commandInvalidService', { n })); continue; }
    groups.add(code);
    const service = model?.services?.find(item => item.serviceCode === code);
    const command = service?.commands?.find((item) => item.commandCode === cmd);
    if (model && !service) issues.push(t('templates.cloud.issues.commandServiceMissing', { n, service: code }));
    else if (model && cmd && !command) issues.push(t('templates.cloud.issues.commandMissing', { n, cmd, service: code }));
    else if (model && param && !command?.requests?.some((item) => item.parameterCode === param)) issues.push(t('templates.cloud.issues.paramMissing', { n, param, service: code, cmd }));
    if (property && !identities.has(servicePointKey(targetCode, property))) issues.push(t('templates.cloud.issues.targetMissing', { n, service: targetCode, property }));
  }
  if (groups.size > MAX_TEMPLATE_SERVICES) issues.push(t('templates.cloud.issues.tooManyServices', { count: groups.size, max: MAX_TEMPLATE_SERVICES }));
  return issues;
}

const groupLabels: Record<'device' | 'cloud' | 'points' | 'commands' | 'advanced', Key> = {
  device: 'templates.params.groups.device', cloud: 'templates.params.groups.cloud', points: 'templates.params.groups.points',
  commands: 'templates.params.groups.commands', advanced: 'templates.params.groups.advanced',
};
export function parameterGroups(fields: TemplateParameter[], values: Record<string, unknown>) {
  return (['device', 'cloud', 'points', 'commands', 'advanced'] as const).map((id) => ({
    id, label: t(groupLabels[id]), fields: fields.filter((field) => (field.group ?? 'device') === id
      && (!field.visibleWhen || values[field.visibleWhen.key] === field.visibleWhen.value)),
  })).filter((group) => group.fields.length);
}
export function modelQueryIdentity(values: Record<string, unknown>): string {
  const product = text(values.productIdentification);
  return product ? JSON.stringify([product, text(values.versionNo)]) : '';
}

/** Naive UI AutoComplete commits option.label, so keep the stored label as the cloud code. */
export function autocompleteChoices(options: ModelFieldOption[]) {
  return options.map(option => ({ value: option.value, label: option.value, displayLabel: option.label }));
}
