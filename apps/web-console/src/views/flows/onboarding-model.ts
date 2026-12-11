import type { FlowTemplate, InstanceInventory, TemplateParameter } from '../../api/types.ts';
import type { Key } from '../../i18n/index.ts';
export type OnboardingStep = 1 | 2 | 3 | 4;
/** `label` is a message key; translate it where it is rendered so it follows the display language. */
export const ONBOARDING_STEPS: ReadonlyArray<{ readonly number: OnboardingStep; readonly label: Key }> = [
  { number: 1, label: 'templates.deploy.steps.connect' }, { number: 2, label: 'templates.deploy.steps.points' },
  { number: 3, label: 'templates.deploy.steps.mapping' }, { number: 4, label: 'templates.deploy.steps.deploy' },
];
const protocols = new Set(['builtin:modbus-tcp', 'builtin:modbus-points', 'builtin:tcp', 'builtin:udp', 'builtin:http-poll', 'builtin:http-receive', 'builtin:mqtt', 'builtin:s7', 'builtin:mc', 'builtin:fins', 'builtin:enip', 'builtin:snmp', 'builtin:bacnet', 'builtin:dlt645', 'builtin:iec104', 'builtin:coap', 'builtin:hj212', 'builtin:opcua', 'builtin:opcua-controlled']);
export function onboardingEnabled(source: string | undefined, editable: boolean): boolean { return editable && Boolean(source && protocols.has(source)); }
export function onboardingGroups(step: OnboardingStep): string[] {
  return step === 1 ? ['device'] : step === 2 ? ['points'] : step === 3 ? ['cloud', 'points', 'commands'] : ['advanced'];
}
/** Only the displayed columns change; the original point objects remain the single draft. */
export function onboardingFields(fields: TemplateParameter[], step: OnboardingStep): TemplateParameter[] {
  const connectionKeys = new Set(['timeoutMs', 'clientTimeout', 'reconnectTimeout', 'applicationUri', 'certificateFile', 'privateKeyFile', 'trustedCertificates', 'revocationList']);
  const grouped = fields.map(field => connectionKeys.has(field.key) ? { ...field, group: 'device' as const } : field);
  if (step !== 2 && step !== 3) return grouped;
  return grouped.map(field => field.key === 'points' && field.type === 'table' ? { ...field,
    columns: (field.columns ?? []).filter(column => ['property', 'serviceCode'].includes(column.key) === (step === 3)),
  } : field);
}
export function protocolReaderReady(target: FlowTemplate | null, inventory: InstanceInventory | null): boolean {
  const requirements = target?.requirements ?? [];
  return Boolean(inventory?.ok && requirements.length && requirements.every(required => {
    const installed = inventory.modules.find(item => item.module === required.module);
    return installed?.version === required.version && installed.enabled && installed.health === 'healthy'
      && required.nodeTypes.every(type => installed.types.includes(type));
  }));
}

/** Pending task cleanup must remain reachable even when its normal wizard step is hidden. */
export function trialPanelVisible(wizard: boolean, step: OnboardingStep, active: boolean): boolean { return !wizard || step === 2 || active; }
