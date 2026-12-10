import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectFacts, LOG_TAIL, type FactSource } from './facts.ts';
import { health, NOW } from './diagnosis.fixtures.ts';
import type { InstanceView } from '../instance/service.ts';

const view = (id: string, running = true): InstanceView => ({ id, name: id, imageTag: '5.0.7', memLimit: 512, cpuLimit: 1, adminRoot: '/', ports: [], state: running ? 'running' : 'exited', running });

function source(over: Partial<FactSource> = {}): FactSource {
  return {
    now: () => NOW,
    instances: async () => [view('a'), view('b'), view('hidden')],
    health: async (id) => ({ ...health(), id }),
    logs: async () => 'line one\nconnect with SECRET-123\n',
    hostStats: async () => ({ cpuCount: 4, loadPercent: 10, memTotalMb: 8000, memUsedMb: 2000, memPercent: 25, memReliable: true, diskTotalGb: 100, diskUsedGb: 40, diskPercent: 40, uptimeSec: 1 }),
    clock: async () => null,
    cloud: () => ({ tenantId: null, state: 'connecting', configured: true, brokerUrl: 'mqtts://x', deviceIdentification: 'd', clientId: 'c', cipherFlag: 0, secure: true, tlsMode: 'server', mqttVersion: 4, rejectUnauthorized: true, lastError: 'bad SECRET-123', lastErrorAt: null, connectedAt: null, published: 0, failed: 0 }) as never,
    spool: async () => null,
    activeAlerts: () => ['cloud', 'instance:a', 'instance:hidden'],
    identityConflicts: () => [
      { nodeId: 'n1', instanceId: 'a', owners: ['hidden', 'b'], use: 'telemetry', count: 2, firstAt: '', lastAt: '' },
      { nodeId: 'n2', instanceId: 'hidden', owners: ['a'], use: 'telemetry', count: 1, firstAt: '', lastAt: '' },
    ] as never,
    devices: (id) => (id === 'a' ? [{ nodeId: 'd1', presence: 'offline' }, { nodeId: 'd2', presence: 'unknown' }, { nodeId: 'd3', presence: 'online' }] : []),
    migrations: () => [{ instanceId: 'a', phase: 'manual_required', error: 'install' }, { instanceId: 'b', phase: 'committed', error: 'none' }],
    proxy: () => ({ configured: false, missingNoProxy: [] }),
    redact: (v) => v.replaceAll('SECRET-123', '***'),
    ...over,
  };
}

test('facts only cover visible instances, and their alerts, conflicts and owners', async () => {
  const { facts } = await collectFacts(source(), { visible: (id) => id !== 'hidden' });
  assert.deepEqual(facts.instances.map((i) => i.id), ['a', 'b']);
  assert.deepEqual(facts.activeAlerts, ['cloud', 'instance:a']);
  assert.deepEqual(facts.identityConflicts.map((c) => [c.nodeId, c.owners]), [['n1', ['b']]]);
  const a = facts.instances[0]!;
  assert.deepEqual(a.devices, { total: 3, offline: ['d1'], unknown: 1 });
  assert.deepEqual(a.migration, { phase: 'manual_required', error: 'install' });
  assert.equal(facts.instances[1]!.migration, null, '已完成的迁移不算');
  const one = await collectFacts(source(), { visible: () => true, instanceId: 'b' });
  assert.deepEqual(one.facts.instances.map((i) => i.id), ['b']);
});

test('logs and cloud errors are redacted before any rule sees them', async () => {
  const { facts } = await collectFacts(source(), { visible: () => true });
  assert.deepEqual(facts.instances[0]!.log, ['line one', 'connect with ***']);
  assert.equal(facts.instances[0]!.logComplete, true);
  assert.equal(facts.cloud!.lastError, 'bad ***');
  const long = await collectFacts(source({ logs: async () => Array.from({ length: LOG_TAIL }, (_, i) => `l${i}`).join('\n') }), { visible: () => true });
  assert.equal(long.facts.instances[0]!.logComplete, false, '读满上限说明更早的日志被截掉了');
});

test('what could not be read is reported as a gap, not treated as healthy', async () => {
  const { facts, gaps } = await collectFacts(source({
    health: async (id) => { if (id === 'b') throw new Error('docker down'); return { ...health(), id }; },
    logs: async (id) => { if (id === 'a') throw new Error('gone'); return ''; },
  }), { visible: (id) => id !== 'hidden' });
  assert.equal(facts.instances[1]!.health, null);
  assert.equal(facts.instances[0]!.log, null);
  assert.equal(facts.clock, null);
  assert.deepEqual(gaps.map((g) => g.item).sort(), ['clock', 'health:b', 'logs:a']);
  assert.match(gaps.find((g) => g.item === 'clock')!.reason.zh, /NTP_SERVER/);
});
