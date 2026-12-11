import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { migrate, openDb } from '../db.ts';
import { FieldRegistry } from '../edge/registry.ts';
import { ValueHistory } from '../edge/history.ts';
import { utcClock } from './anomaly.ts';
import { PointAlarmService } from './service.ts';
import type { DeliveryResult } from './webhook.ts';

const key = randomBytes(32);
const MIN = 60_000, HOUR = 3600_000, DAY = 86_400_000;
const T0 = Date.UTC(2027, 0, 4);
const anomaly = { name: '回水温度', enabled: true, instanceId: 'line-a', nodeId: 'ahu-1', serviceCode: 'default', tagId: 'temp', kind: 'anomaly', severity: 'warning' };

/** 带日周期和少量噪声的温度；确定性的伪随机，结果可复现 */
function temperature(seed = 7): (at: number) => number {
  let s = seed >>> 0;
  const rand = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return (at) => Math.round((20 + 5 * Math.sin((2 * Math.PI * (at % DAY)) / DAY) + (rand() - 0.5) * 0.4) * 100) / 100;
}

function fixture(options: { maxAnomalyRules?: number; maxRules?: number } = {}) {
  const db = openDb(':memory:');
  for (const id of ['line-a', 'line-b']) {
    db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES (?,?,'test',256,0.5,?,'x')").run(id, id, `/red/${id}/`);
  }
  const clock = { now: T0 + 30 * DAY };
  const sent: Array<Record<string, unknown>> = [];
  const make = () => new PointAlarmService({
    db, key, now: () => clock.now, policy: () => null, clock: utcClock, ...options,
    send: async (_url, _secret, payload): Promise<DeliveryResult> => { sent.push(payload as Record<string, unknown>); return { ok: true, status: 204 }; },
  });
  let current = make();
  const registry = new FieldRegistry(db, new ValueHistory(db), (instanceId, values) => current.observe(instanceId, values));
  const record = (at: number, value: unknown, tagId = 'temp') => registry.recordValues('line-a', [{ nodeId: 'ahu-1', serviceCode: 'default', tagId, value, at: new Date(at).toISOString() }]);
  const signal = temperature();
  /** 按 2 分钟一个样本喂正常值，[from, to) */
  const feed = (from: number, to: number) => { for (let at = from; at < to; at += 2 * MIN) record(at, signal(at)); };
  const phases = () => (db.prepare('SELECT phase FROM point_alarm_event ORDER BY seq').all() as { phase: string }[]).map((r) => r.phase);
  const restart = async () => { await current.close(); current = make(); return current; };
  return { db, clock, sent, record, feed, signal, phases, restart, service: () => current };
}

test('an anomaly rule learns the point, flags a glitch with the normal range and recovers', async () => {
  const { db, sent, record, feed, signal, phases, service } = fixture();
  try {
    const rule = service().createRule(anomaly, 'admin');
    assert.equal(rule.sensitivity, 'medium');
    assert.deepEqual(rule.detectors, ['spike', 'stuck', 'profile']);
    assert.equal(service().anomalyStatus(rule), null, '还没收到样本');
    service().saveWebhook({ revision: 0, enabled: true, url: 'https://hooks.example/alarm', secret: 'whsec-0123456789abcdef0123456789' }, 'admin');

    feed(T0, T0 + 47 * HOUR);
    assert.deepEqual(phases(), [], '学习期与正常日周期不报');
    const status = service().anomalyStatus(rule)!;
    assert.equal(status.pointClass, 'analog');
    assert.equal(status.learnedSince, new Date(T0).toISOString(), '学习时长按样本时间算');
    assert.deepEqual(status.ready, { spike: true, stuck: true, profile: false });
    assert.equal(status.band, null, '时段基线要 7 天');
    assert.equal(service().alarms()[0]!.anomaly?.pointClass, 'analog');

    record(T0 + 47 * HOUR, 60);
    assert.deepEqual(phases(), ['triggered']);
    const triggered = service().events().items[0]!;
    assert.match(triggered.message, /^回水温度：突变：现值 60，近期正常 /);
    assert.equal(triggered.anomaly?.detector, 'spike');
    assert.ok(triggered.anomaly!.expected!.high < 30 && triggered.anomaly!.expected!.low > 10, JSON.stringify(triggered.anomaly));
    assert.ok(triggered.anomaly!.score! > 1);

    record(T0 + 47 * HOUR + 2 * MIN, signal(T0 + 47 * HOUR + 2 * MIN));
    assert.deepEqual(phases(), ['triggered', 'recovered']);
    assert.equal(service().events().items[0]!.anomaly, null);

    await service().drain();
    assert.deepEqual(sent.map((p) => p['phase']), ['triggered', 'recovered']);
    assert.deepEqual(Object.keys(sent[0]!['anomaly'] as object).sort(), ['detector', 'expected', 'score']);
    assert.equal(sent[1]!['anomaly'], undefined, '其他事件的负载与原来一样');
  } finally { db.close(); }
});

test('nothing is learned while the alarm is active or suppressed', () => {
  const { db, record, feed, phases, service } = fixture();
  try {
    const rule = service().createRule({ ...anomaly, recoverySec: 3600 }, 'admin');
    feed(T0, T0 + 47 * HOUR);
    const samples = () => service().baselineSummary(rule)!.samples;
    const before = samples();
    record(T0 + 47 * HOUR, 60);
    assert.deepEqual(phases(), ['triggered']);
    assert.equal(samples(), before, '触发的那个样本不学');
    feed(T0 + 47 * HOUR + 2 * MIN, T0 + 48 * HOUR);
    assert.equal(service().alarms()[0]!.status, 'active', '恢复计时还没到');
    assert.equal(samples(), before, '告警期间不学');

    const other = service().createRule({ ...anomaly, name: '供水温度', tagId: 'supply' }, 'admin');
    record(T0, 18, 'supply');
    service().suppress(other.id, 60, 'admin');
    const frozen = service().baselineSummary(other)!.samples;
    for (let at = T0 + 2 * MIN; at < T0 + HOUR; at += 2 * MIN) record(at, 18 + (at % 7), 'supply');
    assert.equal(service().baselineSummary(other)!.samples, frozen, '抑制期间不学');
  } finally { db.close(); }
});

test('baselines are saved at most hourly and on close, and a restart warms the spike window from history', async () => {
  const { db, clock, record, feed, signal, phases, restart, service } = fixture();
  try {
    const rule = service().createRule(anomaly, 'admin');
    feed(T0, T0 + 47 * HOUR);
    const saved = () => db.prepare('SELECT updated_at FROM point_baseline WHERE rule_id = ?').get(rule.id) as { updated_at: number } | undefined;
    await service().tick();
    assert.equal(saved(), undefined, '不到一小时不写');
    clock.now += HOUR;
    await service().tick();
    assert.equal(saved()?.updated_at, clock.now);
    record(T0 + 47 * HOUR, signal(T0 + 47 * HOUR));
    assert.deepEqual(phases(), []);
    const learned = service().baselineSummary(rule)!;

    const next = await restart();
    assert.deepEqual(next.baselineSummary(rule), learned, '关停时补写了最后一小时');
    record(T0 + 47 * HOUR + 2 * MIN, 60);
    assert.deepEqual(phases(), ['triggered'], '重启后第一个毛刺就能判：窗口由历史补齐');
  } finally { db.close(); }
});

test('editing keeps the baseline unless the point changes; relearning drops it and closes the alarm', () => {
  const { db, record, feed, phases, service } = fixture();
  try {
    const rule = service().createRule({ ...anomaly, recoverySec: 3600 }, 'admin');
    feed(T0, T0 + 47 * HOUR);
    const learned = service().baselineSummary(rule)!.samples;
    const tuned = service().updateRule(rule.id, { ...anomaly, recoverySec: 3600, sensitivity: 'low', detectors: ['spike'], revision: rule.revision }, 'admin');
    assert.equal(tuned.sensitivity, 'low');
    assert.equal(service().baselineSummary(tuned)!.samples, learned, '只改灵敏度、检测器时保留基线');

    record(T0 + 47 * HOUR, 60);
    assert.deepEqual(phases(), ['triggered']);
    service().relearn(rule.id, 'admin');
    assert.deepEqual(phases(), ['triggered', 'cleared']);
    assert.equal(service().anomalyStatus(tuned), null);
    assert.equal(service().alarms()[0]!.status, 'normal');
    assert.equal((db.prepare("SELECT COUNT(*) n FROM audit WHERE action = 'point-rule-relearn'").get() as { n: number }).n, 1);

    feed(T0 + 48 * HOUR, T0 + 49 * HOUR);
    const moved = service().updateRule(rule.id, { ...anomaly, tagId: 'supply', revision: tuned.revision }, 'admin');
    assert.equal(service().anomalyStatus(moved), null, '换了点位就从头学');
    assert.equal(db.prepare('SELECT 1 FROM point_baseline WHERE rule_id = ?').get(rule.id), undefined);

    const plain = service().createRule({ ...anomaly, kind: 'threshold', operator: '>', threshold: 30 }, 'admin');
    assert.throws(() => service().relearn(plain.id, 'admin'), /只有异常检测/);
    assert.throws(() => service().relearn('0000000000000000', 'admin'), /不存在/);
  } finally { db.close(); }
});

test('anomaly detection can be enabled for a whole device, numeric points only, within its own cap', () => {
  const { db, record, service } = fixture({ maxAnomalyRules: 4, maxRules: 1 });
  try {
    for (const tag of ['temp', 'supply', 'flow']) record(T0, 1.5, tag);
    record(T0, true, 'running');
    record(T0, 'auto', 'mode');
    service().createRule({ ...anomaly, kind: 'threshold', operator: '>', threshold: 30 }, 'admin');
    service().createRule(anomaly, 'admin');

    const result = service().enableAnomaly({ instanceId: 'line-a', nodeId: 'ahu-1', sensitivity: 'high', detectors: ['stuck', 'spike'], severity: 'info' }, 'admin');
    assert.deepEqual(result.created.map((r) => r.tagId), ['flow', 'supply']);
    assert.ok(result.created.every((r) => r.kind === 'anomaly' && r.sensitivity === 'high' && r.severity === 'info' && r.name === `${r.tagId} 异常检测`));
    assert.deepEqual(result.created[0]!.detectors, ['spike', 'stuck']);
    assert.deepEqual(result.skipped.map((s) => `${s.tagId}:${s.reason}`).sort(), ['mode:不是数值点位', 'running:不是数值点位', 'temp:已有异常检测规则']);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM audit WHERE action = 'point-rule-anomaly-bulk'").get() as { n: number }).n, 1);

    const again = service().enableAnomaly({ instanceId: 'line-a', nodeId: 'ahu-1', tagIds: ['flow', 'ghost'] }, 'admin');
    assert.deepEqual(again.created, []);
    assert.deepEqual(again.skipped.map((s) => s.reason).sort(), ['已有异常检测规则', '设备上没有这个点位']);

    record(T0, 2, 'level'); record(T0, 3, 'speed');
    assert.throws(() => service().enableAnomaly({ instanceId: 'line-a', nodeId: 'ahu-1' }, 'admin'), /异常检测规则数量已达上限（4）/);
    assert.equal(service().rules().filter((r) => r.kind === 'anomaly').length, 3, '超限时一条也不建');
    assert.equal(service().enableAnomaly({ instanceId: 'line-a', nodeId: 'ahu-1', tagIds: ['level'] }, 'admin').created.length, 1);

    for (const [input, error] of [
      [{ instanceId: 'line-a', nodeId: 'ahu-1', extra: 1 }, /未知字段/],
      [{ instanceId: 'line-a', nodeId: 'ahu-1', tagIds: [] }, /tagIds/],
      [{ instanceId: 'line-a', nodeId: 'ahu-1', tagIds: Array.from({ length: 201 }, (_, i) => `t${i}`) }, /tagIds/],
      [{ instanceId: 'line-a', nodeId: 'ahu-1', sensitivity: 'max' }, /灵敏度/],
      [{ instanceId: 'line-x', nodeId: 'ahu-1' }, /实例不存在/],
    ] as Array<[unknown, RegExp]>) assert.throws(() => service().enableAnomaly(input, 'admin'), error, JSON.stringify(input));
  } finally { db.close(); }
});

test('v30 rebuilds the rule table without losing rules, alarm state or events', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  try {
    migrate(db, 29);
    db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES ('line-a','a','test',256,0.5,'/red/line-a/','x')").run();
    db.prepare(`INSERT INTO point_rule(id,name,enabled,instance_id,node_id,service_code,tag_id,kind,operator,threshold,deadband,delay_sec,recovery_sec,severity,revision,created_by,created_at,updated_by,updated_at)
      VALUES ('aaaaaaaaaaaaaaaa','压力',1,'line-a','pump-1','default','p','threshold','>',1.6,0.1,10,5,'critical',3,'admin',1,'admin',2)`).run();
    db.prepare("INSERT INTO point_alarm_state(rule_id,active,incident_id,triggered_at,last_value,last_at) VALUES ('aaaaaaaaaaaaaaaa',1,'inc-1',5,'2',6)").run();
    db.prepare(`INSERT INTO point_alarm_event(id,incident_id,rule_id,rule_name,instance_id,node_id,service_code,tag_id,severity,phase,message,value,actor,occurred_at,webhook)
      VALUES ('e1','inc-1','aaaaaaaaaaaaaaaa','压力','line-a','pump-1','default','p','critical','triggered','压力：高于 1.6','2','',5,'none')`).run();

    assert.equal(migrate(db), 30);
    assert.deepEqual(db.prepare('SELECT id, kind, threshold, revision, sensitivity, detectors FROM point_rule').all(),
      [{ id: 'aaaaaaaaaaaaaaaa', kind: 'threshold', threshold: 1.6, revision: 3, sensitivity: null, detectors: null }]);
    assert.deepEqual(db.prepare('SELECT rule_id, active, incident_id, last_value FROM point_alarm_state').all(),
      [{ rule_id: 'aaaaaaaaaaaaaaaa', active: 1, incident_id: 'inc-1', last_value: '2' }]);
    assert.deepEqual(db.prepare('SELECT id, anomaly FROM point_alarm_event').all(), [{ id: 'e1', anomaly: null }]);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE '%_v29'").get() as { n: number }).n, 0);

    db.prepare("INSERT INTO point_baseline(rule_id, baseline, updated_at) VALUES ('aaaaaaaaaaaaaaaa', '{}', 1)").run();
    db.prepare("DELETE FROM point_rule WHERE id = 'aaaaaaaaaaaaaaaa'").run();
    assert.equal((db.prepare('SELECT COUNT(*) n FROM point_alarm_state').get() as { n: number }).n, 0, '状态仍随规则级联删除');
    assert.equal((db.prepare('SELECT COUNT(*) n FROM point_baseline').get() as { n: number }).n, 0);
    assert.throws(() => db.prepare(`INSERT INTO point_rule(id,name,instance_id,node_id,tag_id,kind,sensitivity,severity,created_by,created_at,updated_by,updated_at)
      VALUES ('bbbbbbbbbbbbbbbb','x','line-a','n','t','anomaly','max','info','a',1,'a',1)`).run(), /CHECK/);
  } finally { db.close(); }
});
