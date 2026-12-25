import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectFacts, LOG_TAIL, MAX_DEVICE_PROBES, type FactSource } from './facts.ts';
import { health, NOW } from './diagnosis.fixtures.ts';
import { diagnose } from './engine.ts';
import { RULES } from './rules.ts';
import type { InstanceView } from '../instance/service.ts';

const view = (id: string, running = true): InstanceView => ({ id, name: id, imageTag: '5.0.7', memLimit: 512, cpuLimit: 1, adminRoot: '/', ports: [], state: running ? 'running' : 'exited', running });

type SourceDevice = ReturnType<FactSource['devices']>[number];
const device = (nodeId: string, presence: SourceDevice['presence'], over: Partial<SourceDevice> = {}): SourceDevice => ({
  nodeId, presence, protocol: 'modbus-tcp', address: '192.0.2.10:502', collector: 'running', failure: null, ...over,
});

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
    devices: (id) => (id === 'a' ? [device('d1', 'offline'), device('d2', 'unknown'), device('d3', 'online')] : []),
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
  assert.deepEqual(a.devices, { total: 3, offline: [{ nodeId: 'd1', protocol: 'modbus-tcp', address: '192.0.2.10:502', collector: 'running', probe: null, failure: null }], unknown: 1 });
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

test('a clock source that does not answer is a gap, and the English reason carries no Chinese note', async () => {
  const { gaps } = await collectFacts(source({
    clock: async () => ({ localTime: '', timezone: 'UTC', uptimeSec: 1, ok: false, server: '192.0.2.1', note: '与 192.0.2.1 对时失败：SNTP 超时（3000ms）' }),
  }), { visible: () => true });
  const clock = gaps.find((g) => g.item === 'clock')!;
  assert.match(clock.reason.zh, /SNTP 超时/);
  assert.match(clock.reason.en, /192\.0\.2\.1 did not answer/);
  assert.doesNotMatch(clock.reason.en, /[一-鿿]/);
});

test('a proxy probe result reaches the facts, and a probe that throws is a gap', async () => {
  const ok = await collectFacts(source({
    proxy: () => ({ configured: true, missingNoProxy: [] }),
    proxyProbe: async () => ({ endpoint: '10.0.0.8:3128', error: 'ECONNREFUSED' }),
  }), { visible: () => true });
  assert.deepEqual(ok.facts.proxy, { configured: true, missingNoProxy: [], probe: { endpoint: '10.0.0.8:3128', error: 'ECONNREFUSED' } });

  const broken = await collectFacts(source({
    proxy: () => ({ configured: true, missingNoProxy: [] }),
    proxyProbe: async () => { throw new Error('boom'); },
  }), { visible: () => true });
  assert.equal(broken.facts.proxy.probe, null);
  assert.ok(broken.gaps.some((g) => g.item === 'proxy'));
});

test('each offline device address is probed once, and only when the answer would mean something', async () => {
  const calls: string[] = [];
  const probing = (devices: SourceDevice[], over: Partial<FactSource> = {}) => source({
    devices: (id) => (id === 'a' ? devices : []),
    deviceProbe: async ({ host, port }) => { calls.push(`${host}:${port}`); return host === '192.0.2.10' ? 'ECONNREFUSED' : null; },
    ...over,
  });
  const { facts } = await collectFacts(probing([
    device('m1', 'offline'), device('m2', 'offline'), device('m3', 'online', { address: '192.0.2.30:502' }),
    device('plc', 'offline', { protocol: 's7', address: '192.0.2.11:102' }),
    device('ups', 'offline', { protocol: 'snmp', address: '192.0.2.12:161' }),
    device('off', 'offline', { address: '192.0.2.13:502', collector: 'stopped' }),
  ]), { visible: () => true });
  assert.deepEqual(calls.sort(), ['192.0.2.10:502', '192.0.2.11:102'], '共用地址只连一次；在线、UDP、采集已停的都不连');
  const refused = { target: '192.0.2.10:502', outcome: 'refused', error: 'ECONNREFUSED' };
  assert.deepEqual(facts.instances[0]!.devices.offline.map((d) => [d.nodeId, d.probe]), [
    ['m1', refused], ['m2', refused], ['plc', { target: '192.0.2.11:102', outcome: 'reachable', error: null }], ['ups', null], ['off', null],
  ]);

  calls.length = 0;
  await collectFacts(probing([device('m1', 'offline')], { instances: async () => [view('a', false)] }), { visible: () => true });
  assert.deepEqual(calls, [], '实例没在运行，设备离线不需要再去连设备');
  await collectFacts(probing(Array.from({ length: MAX_DEVICE_PROBES + 5 }, (_, n) => device(`d${n}`, 'offline', { address: `192.0.2.${n + 100}:502` }))), { visible: () => true });
  assert.equal(calls.length, MAX_DEVICE_PROBES);
});

test('a device probe that throws or fails for a local reason leaves the device unjudged', async () => {
  for (const deviceProbe of [async () => { throw new Error('boom'); }, async () => 'EMFILE']) {
    const { facts } = await collectFacts(source({ devices: (id) => (id === 'a' ? [device('m1', 'offline')] : []), deviceProbe }), { visible: () => true });
    assert.equal(facts.instances[0]!.devices.offline[0]!.probe, null);
  }
});

test('a corrupted buffer that still accepts writes is not also reported as a disk write failure', async () => {
  // 真实 Spool 复现（2026-12-10）：损坏后 writeHealth 记为 failed，但追加照常成功，没有任何写入错误
  const metrics = {
    pending: 3, bytes: 300, maxBytes: 1000, usagePercent: 30, full: false, policy: 'drop-oldest', segments: 2,
    droppedOldest: 0, droppedNewest: 0, rejected: 0, replayed: 1, lastFlushError: '', lastAppendError: '', lastReplayError: '缓存分段损坏',
    corruption: { segment: 1, offset: 46, reason: 'crc-mismatch', segmentBytes: 93 }, writeHealth: 'failed',
  };
  const corrupt = await collectFacts(source({ spool: async () => metrics as never }), { visible: () => true });
  assert.equal(corrupt.facts.spool!.writeError, '');
  assert.notEqual(corrupt.facts.spool!.corrupt, null);

  const both = await collectFacts(source({ spool: async () => ({ ...metrics, lastAppendError: '缓存写入失败（EIO）' }) as never }), { visible: () => true });
  assert.equal(both.facts.spool!.writeError, '缓存写入失败（EIO）', '真有写入错误时照报');

  const plain = await collectFacts(source({ spool: async () => ({ ...metrics, corruption: null }) as never }), { visible: () => true });
  assert.equal(plain.facts.spool!.writeError, 'unknown', '没损坏也说不出原因时如实写 unknown');
});

test('容器缺失的实例不再探测健康和日志，直接说明容器不存在', async () => {
  const asked: string[] = [];
  const { facts, gaps } = await collectFacts(source({
    instances: async () => [{ ...view('gone', false), state: 'missing' }],
    health: async (id) => { asked.push(id); throw new Error('no such container'); },
    logs: async (id) => { asked.push(id); throw new Error('no such container'); },
  }), { visible: () => true });
  assert.deepEqual(asked, []);
  assert.ok(!gaps.some((gap) => /^(health|logs):/.test(gap.item)));
  const report = diagnose(RULES, facts, { locale: 'zh-CN', now: NOW });
  assert.ok(report.findings.some((finding) => finding.ruleId === 'instance-container-missing'), JSON.stringify(report.findings.map((finding) => finding.ruleId)));
});
