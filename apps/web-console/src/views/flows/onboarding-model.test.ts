import assert from 'node:assert/strict';
import test from 'node:test';
import { onboardingEnabled, onboardingFields, onboardingGroups, protocolReaderReady } from './onboarding-model.ts';
import type { FlowTemplate, TemplateParameter } from '../../api/types.ts';
test('only editable protocol templates enter onboarding; snapshots retain their original path', () => {
  assert.equal(onboardingEnabled('builtin:modbus-points', true), true);
  assert.equal(onboardingEnabled('builtin:s7', true), true);
  assert.equal(onboardingEnabled('builtin:hj212', true), true);
  assert.equal(onboardingEnabled('custom', true), false);
  assert.equal(onboardingEnabled('builtin:modbus-tcp', false), false);
});
test('acquisition and mapping steps select columns without mutating the original point schema', () => {
  const fields: TemplateParameter[] = [{ key: 'points', label: '点表', type: 'table', group: 'points', columns: [
    { key: 'source', label: '地址', type: 'text' }, { key: 'property', label: '属性', type: 'text' },
    { key: 'serviceCode', label: '服务', type: 'text' }, { key: 'scale', label: '倍率', type: 'number' },
  ] }];
  assert.deepEqual(onboardingFields(fields, 2)[0]?.columns?.map(x => x.key), ['source', 'scale']);
  assert.deepEqual(onboardingFields(fields, 3)[0]?.columns?.map(x => x.key), ['property', 'serviceCode']);
  assert.equal(fields[0]?.columns?.length, 4);
  assert.deepEqual(onboardingGroups(2), ['points']);
  assert.deepEqual(onboardingGroups(3), ['cloud', 'points', 'commands']);
});
test('trial readiness checks the declared dependency types, including flex-getter', () => {
  const target = { requirements: [{ module: 'modbus', version: '1', nodeTypes: ['modbus-client', 'modbus-flex-getter'] }] } as FlowTemplate;
  const base = { ok: true, modules: [{ module: 'modbus', version: '1', enabled: true, health: 'healthy', types: ['modbus-client', 'modbus-getter'] }] };
  assert.equal(protocolReaderReady(target, base as never), false);
  base.modules[0]!.types.push('modbus-flex-getter');
  assert.equal(protocolReaderReady(target, base as never), true);
  base.modules[0]!.health = 'unknown';
  assert.equal(protocolReaderReady(target, base as never), false);
});

test('certificate and connection timeouts are available before a secured trial', () => {
  const fields: TemplateParameter[] = [{ key: 'certificateFile', label: '证书', type: 'text', group: 'advanced' }, { key: 'silenceTimeout', label: '静默', type: 'number', group: 'advanced' }];
  assert.equal(onboardingFields(fields, 1)[0]?.group, 'device');
  assert.equal(onboardingFields(fields, 1)[1]?.group, 'advanced');
  assert.equal(fields[0]?.group, 'advanced');
});
test('pending cleanup remains visible from every wizard step', async () => {
  const { trialPanelVisible } = await import('./onboarding-model.ts');
  for (const step of [1, 2, 3, 4] as const) assert.equal(trialPanelVisible(true, step, true), true);
  assert.equal(trialPanelVisible(true, 1, false), false);
  assert.equal(trialPanelVisible(true, 2, false), true);
  assert.equal(trialPanelVisible(false, 1, false), true);
});
