import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../db.ts';
import { ALERTS_SCHEMA } from './schema.ts';
import { AlertsService } from './service.ts';
import { DEFAULT_ALERT_CONFIG, type AlertSample, type AlertCloudPort } from './types.ts';

function harness(maxEvents = 10_000) {
  const db = openDb(':memory:');
  if (!db.prepare("SELECT name FROM sqlite_master WHERE name='system_alert_config'").get()) db.exec(ALERTS_SCHEMA);
  let now = 1_000_000;
  let sample: AlertSample = { cloud: { configured: true, online: true, gatewayId: 'gw' }, spool: { usagePercent: 0, writeError: false }, diskPercent: 20, instances: [], certificates: [] };
  const published: string[] = [];
  let fail = false;
  const cloud: AlertCloudPort = {
    validate: async () => ({ brokerUrl: 'mqtt://cloud:1883', gatewayId: 'gw', clientId: '1@1' }),
    publish: async (event) => { if (fail) throw new Error('offline'); published.push(event.id); },
  };
  const deps = { sample: async () => sample, cloud, now: () => now, maxEvents };
  let service = new AlertsService(db, deps);
  return { db, get service() { return service; }, published, setFail: (v: boolean) => { fail = v; }, advance: (ms: number) => { now += ms; },
    sample: (patch: Partial<AlertSample>) => { sample = { ...sample, ...patch }; }, restart: () => { service = new AlertsService(db, deps); } };
}

test('durable debounce, unknown samples and restart do not duplicate or falsely recover an incident', async () => {
  const h = harness();
  h.sample({ diskPercent: 99 });
  await h.service.tick();
  assert.equal(h.service.events().items.length, 0);
  h.advance(DEFAULT_ALERT_CONFIG.debounceSec * 1000);
  await h.service.tick();
  assert.equal(h.service.events().items.length, 1);
  h.restart(); await h.service.tick();
  h.sample({ diskPercent: null }); h.advance(60_000); await h.service.tick();
  assert.equal(h.service.events().items.length, 1);
  h.sample({ diskPercent: 20 }); await h.service.tick();
  h.advance(DEFAULT_ALERT_CONFIG.recoverySec * 1000); await h.service.tick();
  assert.deepEqual(h.service.events().items.map(e => e.phase), ['recovered', 'triggered']);
  h.db.close();
});

test('config is strict, compare-and-swap guarded and atomically audited', async () => {
  const h = harness(), initial = h.service.config();
  await assert.rejects(h.service.save({ ...initial, diskPercent: 0 }, 'a'), /磁盘/);
  await assert.rejects(h.service.save({ ...initial, bogus: true }, 'a'), /未知/);
  const next = await h.service.save({ ...initial, diskPercent: 93 }, 'a');
  assert.equal(next.revision, initial.revision + 1);
  await assert.rejects(h.service.save(initial, 'b'), /已被其他/);
  assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action='system-alert-config'").get() as { n: number }).n, 1);
  h.db.close();
});

test('pending events survive restart and retry with same event id; local-only events never pretend sent', async () => {
  const h = harness();
  const local = h.service.createTest('admin');
  assert.equal(local.delivery, 'local');
  await h.service.save({ ...h.service.config(), cloud: { enabled: true, productIdentification: 'p', versionNo: 'v', serviceCode: 'ops', propertyCode: 'event' } }, 'admin');
  h.setFail(true);
  const event = h.service.createTest('admin');
  await h.service.tick();
  assert.equal(h.service.events().items.find(e => e.id === event.id)?.delivery, 'pending');
  h.restart(); h.setFail(false); h.advance(120_000); await h.service.tick();
  assert.deepEqual(h.published, [event.id]);
  assert.equal(h.service.events().items.find(e => e.id === event.id)?.delivery, 'published');
  await h.service.tick(); assert.deepEqual(h.published, [event.id]);
  h.db.close();
});

test('restart counter baseline is durable and restart deltas expire from the configured window', async () => {
  const h = harness();
  h.sample({ instances: [{ id: 'i', restartCount: 40, running: true }] }); await h.service.tick();
  h.restart(); await h.service.tick(); assert.equal(h.service.events().items.length, 0);
  h.sample({ instances: [{ id: 'i', restartCount: 43, running: true }] }); await h.service.tick();
  h.advance(60_000); await h.service.tick();
  assert.equal(h.service.events().items[0]?.kind, 'instance-restarts');
  h.advance(600_000); await h.service.tick(); h.advance(60_000); await h.service.tick();
  assert.equal(h.service.events().items[0]?.phase, 'recovered'); h.db.close();
});

test('changing delivery mapping pauses old pending records instead of rerouting them', async () => {
  const h = harness();
  await h.service.save({ ...h.service.config(), cloud: { enabled: true, productIdentification: 'p', versionNo: 'v', serviceCode: 'ops', propertyCode: 'event' } }, 'admin');
  const old = h.service.createTest('admin');
  await h.service.save({ ...h.service.config(), cloud: { enabled: true, productIdentification: 'p', versionNo: 'v', serviceCode: 'other', propertyCode: 'event' } }, 'admin');
  await h.service.tick(); assert.equal(h.published.length, 0);
  assert.equal(h.service.events().items.find(e => e.id === old.id)?.delivery, 'pending');
  assert.match(h.service.events().items.find(e => e.id === old.id)?.lastError ?? '', /配置已变更/);
  h.db.close();
});

test('outbox capacity and retention preserve pending records and surface saturation', async () => {
  const h = harness(2);
  await h.service.save({ ...h.service.config(), cloud: { enabled: true, productIdentification: 'p', versionNo: 'v', serviceCode: 'ops', propertyCode: 'event' } }, 'admin');
  const a = h.service.createTest('admin'), b = h.service.createTest('admin');
  assert.throws(() => h.service.createTest('admin'), /队列已满/);
  assert.equal(h.service.events().queueFull, true);
  h.setFail(true); h.advance(366 * 86400_000); await h.service.tick();
  assert.deepEqual(new Set(h.service.events().items.map(e => e.id)), new Set([a.id, b.id]));
  h.setFail(false); h.advance(120_000); await h.service.tick();
  assert.equal(h.service.events().queueFull, false); h.db.close();
});

test('failed occurrence is always delivered before its recovery, despite exponential backoff', async () => {
  const h = harness();
  await h.service.save({ ...h.service.config(), recoverySec: 5, cloud: { enabled: true, productIdentification: 'p', versionNo: 'v', serviceCode: 'ops', propertyCode: 'event' } }, 'admin');
  h.setFail(true); h.sample({ diskPercent: 99 }); await h.service.tick();
  h.advance(30_000); await h.service.tick();
  for (let n = 0; n < 4; n++) { h.advance(60_000); await h.service.tick(); }
  h.sample({ diskPercent: 20 }); await h.service.tick(); h.advance(5000); await h.service.tick();
  const recovery = h.service.events().items[0]!, occurred = h.service.events().items[1]!;
  assert.equal(recovery.phase, 'recovered'); assert.equal(recovery.attempts, 0);
  h.setFail(false); await h.service.tick(); assert.equal(h.published.length, 0);
  h.advance(3600_000); await h.service.tick(); await h.service.tick();
  assert.deepEqual(h.published, [occurred.id, recovery.id]); h.db.close();
});

test('unknown readings break consecutive confirmation; container replacement starts a fresh baseline', async () => {
  const h = harness();
  h.sample({ diskPercent: 99 }); await h.service.tick(); h.advance(20_000);
  h.sample({ diskPercent: null }); await h.service.tick(); h.advance(30_000);
  h.sample({ diskPercent: 99 }); await h.service.tick();
  assert.equal(h.service.events().items.length, 0);
  h.sample({ diskPercent: 20, instances: [{ id: 'i', containerId: 'old', restartCount: 0, running: true }] }); await h.service.tick();
  h.sample({ instances: [{ id: 'i', containerId: 'new', restartCount: 100, running: true }] }); await h.service.tick();
  h.advance(60_000); await h.service.tick(); assert.equal(h.service.events().items.length, 0); h.db.close();
});

test('cloud offline, spool write and certificate conditions are debounced with safe recovery', async () => {
  const h = harness();
  h.sample({ cloud: { configured: true, online: false, gatewayId: 'gw' }, spool: { usagePercent: 99, writeError: true }, certificates: [{ id: 'client', expiresAtMs: 2_000_000 }] });
  await h.service.tick(); h.advance(30_000); await h.service.tick();
  assert.deepEqual(new Set(h.service.events().items.map(e => e.kind)), new Set(['spool-high', 'spool-write', 'certificate-expiry']));
  h.advance(90_000); await h.service.tick();
  assert.equal(h.service.events().active, 4);
  h.sample({ cloud: { configured: false, online: false, gatewayId: '' }, spool: null, certificates: null });
  h.advance(600_000); await h.service.tick(); assert.equal(h.service.events().active, 4, 'disabling cloud is not recovery');
  h.db.close();
});

test('config audit failure rolls back settings revision and candidate state together', async () => {
  const h = harness();
  h.db.exec("CREATE TRIGGER reject_alert_audit BEFORE INSERT ON audit WHEN NEW.action='system-alert-config' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
  await assert.rejects(h.service.save({ ...h.service.config(), diskPercent: 95 }, 'admin'), /audit unavailable/);
  assert.equal(h.service.config().revision, 0); assert.equal(h.service.config().diskPercent, DEFAULT_ALERT_CONFIG.diskPercent);
  h.db.close();
});

test('a stalled cloud publish never blocks another sampling tick or duplicates the in-flight event', async () => {
  const db = openDb(':memory:');
  if (!db.prepare("SELECT name FROM sqlite_master WHERE name='system_alert_config'").get()) db.exec(ALERTS_SCHEMA);
  let samples = 0, publishes = 0, release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const service = new AlertsService(db, { sample: async () => { samples++; return { cloud: null, spool: null, diskPercent: null, instances: null, certificates: null }; }, cloud: {
    validate: async () => ({ gatewayId: 'gw', clientId: '1@1', brokerUrl: 'mqtt://cloud' }),
    publish: async () => { publishes++; await pending; },
  } });
  await service.save({ ...service.config(), cloud: { enabled: true, productIdentification: 'p', versionNo: 'v', serviceCode: 'ops', propertyCode: 'event' } }, 'admin');
  service.createTest('admin');
  const first = service.tick(); await new Promise(resolve => setImmediate(resolve));
  const second = service.tick(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(samples, 2); assert.equal(publishes, 1);
  release(); await Promise.all([first, second]); await service.close(); db.close();
});

test('changing only local thresholds remains possible offline without silently validating a new destination', async () => {
  const db = openDb(':memory:');
  if (!db.prepare("SELECT name FROM sqlite_master WHERE name='system_alert_config'").get()) db.exec(ALERTS_SCHEMA);
  let online = true;
  const service = new AlertsService(db, { sample: async () => ({ cloud: null, spool: null, diskPercent: null, instances: null, certificates: null }), cloud: {
    validate: async () => { if (!online) throw new Error('offline'); return { gatewayId: 'gw', clientId: '1@1', brokerUrl: 'mqtt://cloud' }; }, publish: async () => {},
  } });
  await service.save({ ...service.config(), cloud: { enabled: true, productIdentification: 'p', versionNo: 'v', serviceCode: 'ops', propertyCode: 'event' } }, 'admin');
  online = false;
  const saved = await service.save({ ...service.config(), diskPercent: 95 }, 'admin');
  assert.equal(saved.diskPercent, 95); assert.equal(saved.destination?.gatewayId, 'gw');
  await assert.rejects(service.save({ ...service.config(), cloud: { ...saved.cloud, serviceCode: 'new' } }, 'admin'), /无法校验/);
  db.close();
});

test('retention keeps the evidence for a still active incident, and process downtime is not confirmation time', async () => {
  const h = harness();
  h.sample({ diskPercent: 99 }); await h.service.tick(); h.advance(120_000); h.restart(); await h.service.tick();
  assert.equal(h.service.events().items.length, 0);
  h.advance(30_000); await h.service.tick(); assert.equal(h.service.events().active, 1);
  h.advance(366 * 86400_000); await h.service.tick();
  assert.equal(h.service.events().items.length, 1); assert.equal(h.service.events().items[0]?.phase, 'triggered');
  h.db.close();
});

test('unknown write health after reopen cannot recover a durable spool-write incident', async () => {
  const h = harness();
  h.sample({ spool: { usagePercent: 1, writeError: true } }); await h.service.tick(); h.advance(30_000); await h.service.tick();
  h.restart(); h.sample({ spool: { usagePercent: 1, writeError: null } }); await h.service.tick(); h.advance(60_000); await h.service.tick();
  assert.equal(h.service.events().active, 1); assert.equal(h.service.events().items.length, 1);
  h.sample({ spool: { usagePercent: 1, writeError: false } }); await h.service.tick(); h.advance(30_000); await h.service.tick();
  assert.equal(h.service.events().active, 0); assert.equal(h.service.events().items[0]?.phase, 'recovered'); h.db.close();
});
