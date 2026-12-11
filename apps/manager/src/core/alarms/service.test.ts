import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDb, type Db } from '../db.ts';
import { FieldRegistry } from '../edge/registry.ts';
import { PointAlarmService } from './service.ts';
import type { DeliveryResult } from './webhook.ts';

const key = randomBytes(32);
const threshold = { name: '出口压力过高', enabled: true, instanceId: 'line-a', nodeId: 'pump-1', serviceCode: 'default', tagId: 'pressure', kind: 'threshold', operator: '>', threshold: 1.6, deadband: 0.1, delaySec: 10, recoverySec: 5, severity: 'critical' };

function fixture(options: { send?: (url: string, secret: string, payload: unknown) => Promise<DeliveryResult>; policy?: (address: string) => string | null } = {}) {
  const db = openDb(':memory:');
  for (const id of ['line-a', 'line-b']) {
    db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES (?,?,'test',256,0.5,?,'x')").run(id, id, `/red/${id}/`);
  }
  const clock = { now: 1_800_000_000_000 };
  const sent: Array<{ url: string; secret: string; payload: Record<string, unknown> }> = [];
  const make = () => new PointAlarmService({
    db, key, now: () => clock.now, policy: options.policy ?? (() => null),
    send: async (url, secret, payload) => {
      sent.push({ url, secret, payload: payload as Record<string, unknown> });
      return options.send ? options.send(url, secret, payload) : { ok: true, status: 200 };
    },
  });
  const service = make();
  let current = service;
  const registry = new FieldRegistry(db, undefined, (instanceId, values) => current.observe(instanceId, values));
  const record = (value: unknown, extra: Record<string, unknown> = {}) => registry.recordValues('line-a', [{ nodeId: 'pump-1', serviceCode: 'default', tagId: 'pressure', value, ...extra }]);
  const advance = (seconds: number) => { clock.now += seconds * 1000; };
  const phases = (db2: Db = db) => (db2.prepare('SELECT phase FROM point_alarm_event ORDER BY seq').all() as { phase: string }[]).map((r) => r.phase);
  const restart = () => { current = make(); return current; };
  return { db, service, record, advance, phases, clock, sent, restart, registry };
}

test('threshold alarms wait for their delay, survive the deadband and recover after the recovery delay', async () => {
  const { db, service, record, advance, phases } = fixture();
  try {
    const rule = service.createRule(threshold, 'admin');
    assert.match(rule.id, /^[0-9a-f]{16}$/);
    record(1.7);
    assert.equal(service.alarms()[0]!.status, 'pending');
    advance(5); record(1.7);
    await service.tick();
    assert.deepEqual(phases(), []);
    advance(5);
    // 按变化上报的设备不会再发新值：计时由定时器落定
    await service.tick();
    assert.deepEqual(phases(), ['triggered']);
    const view = service.alarms()[0]!;
    assert.equal(view.status, 'active');
    assert.equal(view.lastValue, 1.7);
    assert.ok(view.incidentId);
    const event = service.events().items[0]!;
    assert.equal(event.value, 1.7);
    assert.match(event.message, /高于 1.6/);
    advance(2); record(1.55);
    await service.tick();
    assert.equal(service.alarms()[0]!.status, 'active', 'inside the deadband');
    advance(1); record(1.45);
    advance(4); await service.tick();
    assert.deepEqual(phases(), ['triggered']);
    advance(1); await service.tick();
    assert.deepEqual(phases(), ['triggered', 'recovered']);
    const [recovered, triggered] = service.events().items;
    assert.equal(recovered!.incidentId, triggered!.incidentId);
    assert.equal(service.alarms()[0]!.status, 'normal');
    const audit = db.prepare("SELECT action, module, instance_id FROM audit WHERE action LIKE 'point-%'").all();
    assert.deepEqual(audit, [{ action: 'point-rule-create', module: 'alarms', instance_id: 'line-a' }]);
  } finally { db.close(); }
});

test('unknown readings interrupt timers and never recover an active alarm', async () => {
  const { db, service, record, advance, phases } = fixture();
  try {
    service.createRule(threshold, 'admin');
    record(1.7);
    advance(5); record(1.7, { quality: 'bad' });
    assert.equal(service.alarms()[0]!.status, 'normal');
    advance(6); await service.tick();
    assert.deepEqual(phases(), []);
    record(2); advance(10); await service.tick();
    assert.deepEqual(phases(), ['triggered']);
    for (const value of ['offline', null, { raw: 1 }]) { record(value); advance(10); await service.tick(); }
    record(1, { quality: 'uncertain' }); advance(10); await service.tick();
    assert.deepEqual(phases(), ['triggered'], 'unknown is not normal');
  } finally { db.close(); }
});

test('rate rules compare the change per minute between samples', () => {
  const { db, service, record, phases } = fixture();
  try {
    service.createRule({ ...threshold, kind: 'rate', operator: undefined, threshold: undefined, deadband: undefined, ratePerMinute: 5, delaySec: 0, recoverySec: 0 }, 'admin');
    record(10, { at: '2027-01-01T00:00:00.000Z' });
    assert.deepEqual(phases(), [], 'first sample has nothing to compare with');
    record(13, { at: '2027-01-01T00:00:30.000Z' });
    assert.deepEqual(phases(), ['triggered']);
    record(13.1, { at: '2027-01-01T00:01:30.000Z' });
    assert.deepEqual(phases(), ['triggered', 'recovered']);
    record(99, { at: '2027-01-01T00:01:30.000Z' });
    assert.deepEqual(phases(), ['triggered', 'recovered'], 'no elapsed time means no rate');
  } finally { db.close(); }
});

test('stale rules fire when a point stops reporting and clear on the next value', async () => {
  const { db, service, record, advance, phases } = fixture();
  try {
    service.createRule({ ...threshold, kind: 'stale', operator: undefined, threshold: undefined, deadband: undefined, staleSec: 30, delaySec: 0, recoverySec: 0 }, 'admin');
    service.createRule({ ...threshold, name: 'gone', instanceId: 'line-b', kind: 'stale', operator: undefined, threshold: undefined, deadband: undefined, staleSec: 30, delaySec: 0, recoverySec: 0 }, 'admin');
    db.prepare("DELETE FROM instance WHERE id = 'line-b'").run();
    advance(20); await service.tick();
    assert.deepEqual(phases(), [], 'baseline is the Manager start, not the epoch');
    advance(11); await service.tick();
    assert.deepEqual(phases(), ['triggered'], 'only the rule whose instance still exists');
    record(1);
    assert.deepEqual(phases(), ['triggered', 'recovered']);
  } finally { db.close(); }
});

test('acknowledge and suppress are explicit, audited and enforce their preconditions', async () => {
  const { db, service, record, advance, phases } = fixture();
  try {
    const rule = service.createRule({ ...threshold, delaySec: 0, recoverySec: 0 }, 'admin');
    assert.throws(() => service.acknowledge(rule.id, 'op'), /没有告警/);
    record(2);
    const ack = service.acknowledge(rule.id, 'op', '  已通知巡检 ');
    assert.equal(ack.actor, 'op');
    assert.match(ack.message, /op 已确认（已通知巡检）/);
    assert.equal(service.alarms()[0]!.acknowledgedBy, 'op');
    assert.equal(service.activeCount().unacknowledged, 0);
    assert.throws(() => service.acknowledge(rule.id, 'op'), /已由 op 确认/);
    assert.throws(() => service.suppress(rule.id, 0, 'op'), /没有被抑制/);
    assert.throws(() => service.suppress(rule.id, 10081, 'op'), /0—10080/);
    service.suppress(rule.id, 10, 'op');
    assert.ok(service.alarms()[0]!.suppressedUntil);
    record(1);
    assert.deepEqual(phases(), ['triggered', 'acknowledged', 'suppressed'], 'no events while suppressed');
    advance(601); await service.tick();
    assert.deepEqual(phases(), ['triggered', 'acknowledged', 'suppressed', 'recovered'], 're-evaluated with the latest value when suppression expires');
    record(2);
    service.suppress(rule.id, 5, 'op');
    record(1);
    service.suppress(rule.id, 0, 'op');
    assert.deepEqual(phases().slice(-4), ['triggered', 'suppressed', 'unsuppressed', 'recovered'], 'cancel re-evaluates immediately');
    const audit = (db.prepare("SELECT action FROM audit WHERE action LIKE 'point-alarm-%' ORDER BY id").all() as { action: string }[]).map((r) => r.action);
    assert.deepEqual(audit, ['point-alarm-ack', 'point-alarm-suppress', 'point-alarm-suppress', 'point-alarm-suppress']);
  } finally { db.close(); }
});

test('editing or deleting a rule closes its incident and starts over', () => {
  const { db, service, record, phases } = fixture();
  try {
    const rule = service.createRule({ ...threshold, delaySec: 0 }, 'admin');
    record(2);
    assert.throws(() => service.updateRule(rule.id, { ...threshold, revision: 9 }, 'admin'), /其他人修改/);
    assert.throws(() => service.updateRule(rule.id, { ...threshold, instanceId: 'nope', revision: 1 }, 'admin'), /实例不存在/);
    const updated = service.updateRule(rule.id, { ...threshold, threshold: 5, delaySec: 0, revision: 1 }, 'admin');
    assert.equal(updated.revision, 2);
    assert.deepEqual(phases(), ['triggered', 'cleared']);
    assert.equal(service.alarms()[0]!.status, 'normal');
    record(6);
    service.deleteRule(rule.id, 'admin');
    assert.deepEqual(phases(), ['triggered', 'cleared', 'triggered', 'cleared']);
    assert.equal(service.alarms().length, 0);
    assert.equal(service.events().items.length, 4, 'history outlives the rule');
    assert.throws(() => service.deleteRule(rule.id, 'admin'), /规则不存在/);
    record(9);
    assert.equal(phases().length, 4, 'deleted rules stop evaluating');
    const disabled = service.createRule({ ...threshold, enabled: false, delaySec: 0 }, 'admin');
    record(9);
    assert.equal(phases().length, 4, 'disabled rules do not evaluate');
    assert.equal(service.alarms().find((a) => a.ruleId === disabled.id)!.enabled, false);
  } finally { db.close(); }
});

test('a Manager restart keeps active alarms but forgets unconfirmed timers', async () => {
  const { db, service, record, advance, phases, restart } = fixture();
  try {
    service.createRule({ ...threshold, delaySec: 0, recoverySec: 10 }, 'admin');
    record(2);
    record(1);
    assert.equal(service.alarms()[0]!.status, 'active');
    const next = restart();
    advance(11); await next.tick();
    assert.deepEqual(phases(), ['triggered'], 'recovery timer did not survive the restart');
    assert.equal(next.alarms()[0]!.status, 'active');
    record(1); advance(10); await next.tick();
    assert.deepEqual(phases(), ['triggered', 'recovered']);
  } finally { db.close(); }
});

test('rule count is capped and missing instances are rejected', () => {
  const db = openDb(':memory:');
  try {
    db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES ('line-a','a','test',256,0.5,'/red/line-a/','x')").run();
    const service = new PointAlarmService({ db, key, maxRules: 1, policy: () => null });
    service.createRule(threshold, 'admin');
    assert.throws(() => service.createRule(threshold, 'admin'), /上限/);
    assert.throws(() => service.createRule({ ...threshold, instanceId: 'line-x' }, 'admin'), /实例不存在/);
  } finally { db.close(); }
});

test('listing respects instance visibility', () => {
  const { db, service, record } = fixture();
  try {
    service.createRule({ ...threshold, delaySec: 0 }, 'admin');
    service.createRule({ ...threshold, instanceId: 'line-b', delaySec: 0 }, 'admin');
    record(2);
    const onlyB = (id: string) => id === 'line-b';
    assert.deepEqual(service.alarms(onlyB).map((a) => a.instanceId), ['line-b']);
    assert.equal(service.activeCount(onlyB).active, 0);
    assert.equal(service.activeCount().active, 1);
    assert.equal(service.events({ visible: onlyB }).items.length, 0);
    assert.equal(service.events({ instanceId: 'line-a' }).items.length, 1);
    assert.throws(() => service.events({ limit: 0 }), /分页/);
  } finally { db.close(); }
});

test('a failing alarm listener never loses the recorded value', () => {
  const db = openDb(':memory:');
  try {
    db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES ('line-a','a','test',256,0.5,'/red/line-a/','x')").run();
    const registry = new FieldRegistry(db, undefined, () => { throw new Error('boom'); });
    const warn = console.warn;
    console.warn = () => {};
    try { assert.equal(registry.recordValues('line-a', [{ nodeId: 'n', tagId: 't', value: 3 }]), 1); } finally { console.warn = warn; }
    assert.equal(registry.tags('line-a')[0]!.lastValue, 3);
  } finally { db.close(); }
});

test('webhook settings are validated, the secret is write-only and URLs are redacted in audit', async () => {
  const { db, service } = fixture({ policy: (address) => (address === '127.0.0.1' ? 'blocked' : null) });
  try {
    const initial = service.webhook();
    assert.deepEqual({ enabled: initial.enabled, url: initial.url, secretSet: initial.secretSet, revision: initial.revision }, { enabled: false, url: '', secretSet: false, revision: 0 });
    assert.throws(() => service.saveWebhook({ revision: 0, enabled: true, url: 'https://hooks.example/a' }, 'admin'), /签名密钥/);
    assert.throws(() => service.saveWebhook({ revision: 0, enabled: true, url: 'http://127.0.0.1:9/a', secret: 's'.repeat(32) }, 'admin'), /blocked/);
    assert.throws(() => service.saveWebhook({ revision: 0, enabled: true, url: 'https://u:p@hooks.example/a', secret: 's'.repeat(32) }, 'admin'), /账号或口令/);
    assert.throws(() => service.saveWebhook({ revision: 0, enabled: true, url: 'ftp://hooks.example/a', secret: 's'.repeat(32) }, 'admin'), /http 或 https/);
    assert.throws(() => service.saveWebhook({ revision: 0, enabled: true, url: 'https://hooks.example/a', secret: 'short' }, 'admin'), /签名密钥/);
    assert.throws(() => service.saveWebhook({ revision: 0, enabled: true, url: 'https://hooks.example/a', secret: 's'.repeat(32), extra: 1 }, 'admin'), /未知字段/);
    const secret = 'whsec-0123456789abcdef0123456789';
    const saved = service.saveWebhook({ revision: 0, enabled: true, url: 'https://hooks.example/a?access_token=topsecret', secret }, 'admin');
    assert.equal(saved.secretSet, true);
    assert.equal(saved.revision, 1);
    assert.ok(!JSON.stringify(saved).includes(secret));
    assert.throws(() => service.saveWebhook({ revision: 0, enabled: false, url: '' }, 'admin'), /其他管理员/);
    const kept = service.saveWebhook({ revision: 1, enabled: true, url: 'https://hooks.example/b' }, 'admin');
    assert.equal(kept.secretSet, true, 'omitting the secret keeps it');
    const stored = db.prepare('SELECT secret_enc FROM alarm_webhook').get() as { secret_enc: string };
    assert.ok(!stored.secret_enc.includes(secret));
    const audit = db.prepare("SELECT target, detail FROM audit WHERE action = 'alarm-webhook-update' ORDER BY id").all() as { target: string; detail: string }[];
    assert.equal(audit.length, 2);
    assert.ok(audit.every((row) => !row.detail.includes('topsecret') && !row.detail.includes(secret) && !row.target.includes('topsecret')));
    assert.match(audit[0]!.detail, /hooks\.example\/a\?…/);
    const test = await service.testWebhook('admin');
    assert.equal(test.ok, true);
    assert.equal((db.prepare("SELECT result FROM audit WHERE action = 'alarm-webhook-test'").get() as { result: string }).result, 'ok');
  } finally { db.close(); }
});

test('webhook delivery is ordered, retried with backoff and gives up after a day', async () => {
  let fail = true;
  const { db, service, record, advance, sent } = fixture({ send: async () => (fail ? { ok: false, error: '接收方返回 HTTP 503', status: 503 } : { ok: true, status: 204 }) });
  try {
    service.createRule({ ...threshold, delaySec: 0, recoverySec: 0 }, 'admin');
    record(2);
    assert.equal((db.prepare('SELECT webhook FROM point_alarm_event').get() as { webhook: string }).webhook, 'none', 'events before the webhook existed are local only');
    service.saveWebhook({ revision: 0, enabled: true, url: 'https://hooks.example/alarm', secret: 'whsec-0123456789abcdef0123456789' }, 'admin');
    record(1);
    record(2);
    await service.drain();
    assert.equal(sent.length, 1, 'the second event waits behind the first');
    assert.equal(sent[0]!.payload['phase'], 'recovered');
    assert.equal(sent[0]!.secret, 'whsec-0123456789abcdef0123456789');
    let view = service.webhook();
    assert.equal(view.pending, 2);
    assert.match(view.lastError, /503/);
    await service.drain();
    assert.equal(sent.length, 1, 'backoff holds the retry');
    fail = false;
    advance(5); await service.drain();
    assert.deepEqual(sent.map((s) => s.payload['phase']), ['recovered', 'recovered', 'triggered']);
    const payload = sent[2]!.payload;
    assert.deepEqual(Object.keys(payload).sort(), ['actor', 'id', 'incidentId', 'message', 'occurredAt', 'phase', 'point', 'rule', 'severity', 'type', 'value'].sort());
    assert.deepEqual(payload['point'], { instanceId: 'line-a', nodeId: 'pump-1', serviceCode: 'default', tagId: 'pressure' });
    assert.equal(payload['value'], 2);
    view = service.webhook();
    assert.equal(view.pending, 0);
    assert.ok(view.lastDeliveredAt);
    fail = true;
    record(1);
    await service.drain();
    advance(25 * 3600); await service.drain();
    view = service.webhook();
    assert.equal(view.pending, 0);
    assert.equal(view.failed, 1);
    assert.match(view.lastError, /24 小时/);
  } finally { db.close(); }
});
