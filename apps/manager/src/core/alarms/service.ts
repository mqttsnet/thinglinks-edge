/**
 * 点位告警服务：规则管理、求值状态机、确认 / 抑制、事件流水与 Webhook 投递。
 *
 * 状态机（每条规则一个）：
 *   正常 ──条件满足──▶ 待触发（内存里计时 delaySec）──▶ 告警（落库，写 triggered 事件）
 *   告警 ──条件不满足──▶ 待恢复（计时 recoverySec）──▶ 正常（写 recovered 事件）
 *   告警中可以「确认」（仍是告警，只记谁看到了）；任何时候可以「抑制到某时刻」——
 *   抑制期间不产生新事件，到期后按最近一次的值重新判定。
 *
 * 求值入口有两个：
 *   1. FieldRegistry.recordValues 写完当前值之后回调 observe() —— 阈值、变化率、失联恢复；
 *   2. 定时 tick() —— 失联判定、把持续计时已满的候选落定、抑制到期、Webhook 投递、清理。
 *      第 2 条不能省：按变化上报的设备，值超限后可能再也不发新值，光靠第 1 条永远等不到计时结束。
 *
 * 规则一旦修改、停用或删除，正在进行的告警以 cleared 事件关闭，按新定义从头判定 ——
 * 拿旧阈值触发的告警挂在新规则下面，谁也说不清它到底意味着什么。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { recordAudit, type Db } from '../db.ts';
import { decryptSecret, encryptSecret } from '../auth/crypto.ts';
import { VERSION } from '../version.ts';
import type { RecordedValue } from '../edge/registry.ts';
import { conditionText, numeric, ratePerMinute, thresholdBad, validateRule } from './rules.ts';
import { defaultAddressPolicy, deliver, redactUrl, validateWebhookUrl, type AddressPolicy, type DeliveryResult } from './webhook.ts';
import {
  PointAlarmError,
  type AlarmPhase, type PointAlarmEvent, type PointAlarmView, type PointRule, type WebhookView,
} from './types.ts';

export type { RecordedValue } from '../edge/registry.ts';

export interface PointAlarmDeps {
  db: Db;
  /** 加密 Webhook 密钥用；与实例凭据同一把主密钥派生的钥匙 */
  key: Buffer;
  now?: () => number;
  policy?: AddressPolicy;
  send?: typeof deliver;
  intervalMs?: number;
  maxRules?: number;
  maxEvents?: number;
  retentionDays?: number;
}

interface RuleRow {
  id: string; name: string; enabled: number; instance_id: string; node_id: string; service_code: string; tag_id: string;
  kind: PointRule['kind']; operator: PointRule['operator']; threshold: number | null; deadband: number;
  rate_per_min: number | null; stale_sec: number | null; delay_sec: number; recovery_sec: number; severity: PointRule['severity'];
  revision: number; created_by: string; created_at: number; updated_by: string; updated_at: number;
}
interface StateRow {
  rule_id: string; active: number; incident_id: string; triggered_at: number | null; acked_at: number | null; acked_by: string | null;
  suppressed_until: number | null; suppressed_by: string | null;
}
interface EventRow {
  seq: number; id: string; incident_id: string; rule_id: string; rule_name: string; instance_id: string; node_id: string;
  service_code: string; tag_id: string; severity: PointRule['severity']; phase: AlarmPhase; message: string; value: string | null;
  actor: string; occurred_at: number; webhook: PointAlarmEvent['webhook']; attempts: number; next_attempt: number;
  last_error: string; delivered_at: number | null;
}
interface WebhookRow { enabled: number; url: string; secret_enc: string; revision: number; updated_by: string; updated_at: number | null }
interface Memory {
  candidate?: { bad: boolean; since: number } | undefined;
  previous?: { value: number; at: number } | undefined;
  last?: { value: unknown; quality: string; bad: boolean | null } | undefined;
}

const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
const pointKey = (instanceId: string, nodeId: string, serviceCode: string, tagId: string) => `${instanceId}\u0000${nodeId}\u0000${serviceCode}\u0000${tagId}`;
const WEBHOOK_GIVE_UP_MS = 24 * 3600_000;
const SECRET_MIN = 16;
const SECRET_MAX = 256;

function mapRule(r: RuleRow): PointRule {
  return {
    id: r.id, name: r.name, enabled: r.enabled === 1, instanceId: r.instance_id, nodeId: r.node_id, serviceCode: r.service_code, tagId: r.tag_id,
    kind: r.kind, operator: r.operator, threshold: r.threshold, deadband: r.deadband, ratePerMinute: r.rate_per_min, staleSec: r.stale_sec,
    delaySec: r.delay_sec, recoverySec: r.recovery_sec, severity: r.severity, revision: r.revision,
    createdBy: r.created_by, createdAt: iso(r.created_at)!, updatedBy: r.updated_by, updatedAt: iso(r.updated_at)!,
  };
}
function parseValue(text: string | null): unknown {
  if (text === null) return null;
  try { return JSON.parse(text) as unknown; } catch { return null; }
}
function mapEvent(r: EventRow): PointAlarmEvent {
  return {
    id: r.id, seq: r.seq, incidentId: r.incident_id, ruleId: r.rule_id, ruleName: r.rule_name, instanceId: r.instance_id, nodeId: r.node_id,
    serviceCode: r.service_code, tagId: r.tag_id, severity: r.severity, phase: r.phase, message: r.message, value: parseValue(r.value),
    actor: r.actor, occurredAt: iso(r.occurred_at)!, webhook: r.webhook, attempts: r.attempts, lastError: r.last_error, deliveredAt: iso(r.delivered_at),
  };
}
/** 事件里只留值的一个小摘要：超长字符串、大对象进事件表和 Webhook 都没有意义 */
function valueText(value: unknown): string | null {
  if (value === undefined) return null;
  const text = JSON.stringify(value);
  return text.length <= 256 ? text : JSON.stringify(typeof value === 'string' ? `${value.slice(0, 240)}…` : '[值过长，未记录]');
}

export class PointAlarmService {
  readonly #db: Db;
  readonly #deps: PointAlarmDeps;
  readonly #policy: AddressPolicy;
  readonly #startedAt: number;
  #index = new Map<string, PointRule[]>();
  #memory = new Map<string, Memory>();
  #timer: NodeJS.Timeout | undefined;
  #ticking: Promise<void> | undefined;
  #draining: Promise<void> | undefined;
  #lastPrune = 0;
  #closed = false;

  constructor(deps: PointAlarmDeps) {
    this.#db = deps.db;
    this.#deps = deps;
    this.#policy = deps.policy ?? defaultAddressPolicy();
    this.#startedAt = this.#now();
    this.#reindex();
  }

  #now(): number { return this.#deps.now?.() ?? Date.now(); }
  #reindex(): void {
    this.#index.clear();
    for (const rule of this.rules()) {
      if (!rule.enabled) continue;
      const key = pointKey(rule.instanceId, rule.nodeId, rule.serviceCode, rule.tagId);
      this.#index.set(key, [...(this.#index.get(key) ?? []), rule]);
    }
    const live = new Set([...this.#index.values()].flat().map((r) => r.id));
    for (const id of this.#memory.keys()) if (!live.has(id)) this.#memory.delete(id);
  }
  #mem(ruleId: string): Memory {
    let memory = this.#memory.get(ruleId);
    if (!memory) { memory = {}; this.#memory.set(ruleId, memory); }
    return memory;
  }
  #state(ruleId: string): StateRow {
    return (this.#db.prepare('SELECT * FROM point_alarm_state WHERE rule_id = ?').get(ruleId) as StateRow | undefined)
      ?? { rule_id: ruleId, active: 0, incident_id: '', triggered_at: null, acked_at: null, acked_by: null, suppressed_until: null, suppressed_by: null };
  }
  #saveState(state: StateRow): void {
    this.#db.prepare(`INSERT INTO point_alarm_state(rule_id, active, incident_id, triggered_at, acked_at, acked_by, suppressed_until, suppressed_by)
      VALUES (@rule_id, @active, @incident_id, @triggered_at, @acked_at, @acked_by, @suppressed_until, @suppressed_by)
      ON CONFLICT(rule_id) DO UPDATE SET active = excluded.active, incident_id = excluded.incident_id, triggered_at = excluded.triggered_at,
        acked_at = excluded.acked_at, acked_by = excluded.acked_by, suppressed_until = excluded.suppressed_until, suppressed_by = excluded.suppressed_by`).run(state);
  }
  #webhookRow(): WebhookRow { return this.#db.prepare('SELECT * FROM alarm_webhook WHERE id = 1').get() as WebhookRow; }
  #event(rule: PointRule, phase: AlarmPhase, incidentId: string, message: string, value: unknown, actor = ''): PointAlarmEvent {
    const now = this.#now(), id = randomUUID(), webhook = this.#webhookRow().enabled === 1 ? 'pending' : 'none';
    const info = this.#db.prepare(`INSERT INTO point_alarm_event(id, incident_id, rule_id, rule_name, instance_id, node_id, service_code, tag_id,
      severity, phase, message, value, actor, occurred_at, webhook) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, incidentId, rule.id, rule.name, rule.instanceId, rule.nodeId, rule.serviceCode, rule.tagId, rule.severity, phase,
      message.slice(0, 300), valueText(value), actor, now, webhook);
    if (webhook === 'pending') queueMicrotask(() => { void this.drain(); });
    return mapEvent(this.#db.prepare('SELECT * FROM point_alarm_event WHERE seq = ?').get(info.lastInsertRowid) as EventRow);
  }

  // ── 规则 ───────────────────────────────────────────────────
  rules(): PointRule[] {
    return (this.#db.prepare('SELECT * FROM point_rule ORDER BY instance_id, name, id').all() as RuleRow[]).map(mapRule);
  }
  rule(id: string): PointRule | undefined {
    const row = this.#db.prepare('SELECT * FROM point_rule WHERE id = ?').get(id) as RuleRow | undefined;
    return row && mapRule(row);
  }
  #assertInstance(instanceId: string): void {
    if (!this.#db.prepare('SELECT 1 FROM instance WHERE id = ?').get(instanceId)) throw new PointAlarmError('实例不存在', 404);
  }
  createRule(input: unknown, actor: string): PointRule {
    const rule = validateRule(input);
    this.#assertInstance(rule.instanceId);
    const created = this.#db.transaction(() => {
      const count = (this.#db.prepare('SELECT COUNT(*) AS n FROM point_rule').get() as { n: number }).n;
      if (count >= (this.#deps.maxRules ?? 1000)) throw new PointAlarmError(`规则数量已达上限（${this.#deps.maxRules ?? 1000}）`, 409);
      const id = randomBytes(8).toString('hex'), now = this.#now();
      this.#db.prepare(`INSERT INTO point_rule(id, name, enabled, instance_id, node_id, service_code, tag_id, kind, operator, threshold, deadband,
        rate_per_min, stale_sec, delay_sec, recovery_sec, severity, revision, created_by, created_at, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`).run(
        id, rule.name, rule.enabled ? 1 : 0, rule.instanceId, rule.nodeId, rule.serviceCode, rule.tagId, rule.kind, rule.operator, rule.threshold,
        rule.deadband, rule.ratePerMinute, rule.staleSec, rule.delaySec, rule.recoverySec, rule.severity, actor, now, actor, now);
      const saved = this.rule(id)!;
      recordAudit(this.#db, { actor, action: 'point-rule-create', target: saved.name, instanceId: saved.instanceId, detail: JSON.stringify({ rule: saved }), result: 'ok' });
      return saved;
    })();
    this.#reindex();
    return created;
  }
  updateRule(id: string, input: unknown, actor: string): PointRule {
    const body = input && typeof input === 'object' && !Array.isArray(input) ? { ...(input as Record<string, unknown>) } : input;
    const revision = (body as Record<string, unknown> | undefined)?.['revision'];
    if (body && typeof body === 'object') delete (body as Record<string, unknown>)['revision'];
    const next = validateRule(body);
    this.#assertInstance(next.instanceId);
    const updated = this.#db.transaction(() => {
      const before = this.rule(id);
      if (!before) throw new PointAlarmError('规则不存在', 404);
      if (revision !== before.revision) throw new PointAlarmError('规则已被其他人修改，请刷新后重试', 409);
      this.#closeIncident(before, '规则已修改，原告警关闭，按新条件重新判定', actor);
      this.#db.prepare(`UPDATE point_rule SET name = ?, enabled = ?, instance_id = ?, node_id = ?, service_code = ?, tag_id = ?, kind = ?, operator = ?,
        threshold = ?, deadband = ?, rate_per_min = ?, stale_sec = ?, delay_sec = ?, recovery_sec = ?, severity = ?, revision = revision + 1,
        updated_by = ?, updated_at = ? WHERE id = ?`).run(
        next.name, next.enabled ? 1 : 0, next.instanceId, next.nodeId, next.serviceCode, next.tagId, next.kind, next.operator, next.threshold,
        next.deadband, next.ratePerMinute, next.staleSec, next.delaySec, next.recoverySec, next.severity, actor, this.#now(), id);
      this.#db.prepare('DELETE FROM point_alarm_state WHERE rule_id = ?').run(id);
      const after = this.rule(id)!;
      recordAudit(this.#db, { actor, action: 'point-rule-update', target: after.name, instanceId: after.instanceId, detail: JSON.stringify({ before, after }), result: 'ok' });
      return after;
    })();
    this.#memory.delete(id);
    this.#reindex();
    return updated;
  }
  deleteRule(id: string, actor: string): void {
    this.#db.transaction(() => {
      const before = this.rule(id);
      if (!before) throw new PointAlarmError('规则不存在', 404);
      this.#closeIncident(before, '规则已删除，原告警关闭', actor);
      this.#db.prepare('DELETE FROM point_rule WHERE id = ?').run(id);
      recordAudit(this.#db, { actor, action: 'point-rule-delete', target: before.name, instanceId: before.instanceId, detail: JSON.stringify({ rule: before }), result: 'ok' });
    })();
    this.#memory.delete(id);
    this.#reindex();
  }
  #closeIncident(rule: PointRule, message: string, actor: string): void {
    const state = this.#state(rule.id);
    if (state.active === 1) this.#event(rule, 'cleared', state.incident_id, message, undefined, actor);
  }

  // ── 求值 ───────────────────────────────────────────────────
  /** FieldRegistry 写完当前值后的回调。出错不能影响采集入库，由调用方兜住 */
  observe(instanceId: string, values: readonly RecordedValue[]): void {
    if (this.#index.size === 0) return;
    const now = this.#now();
    for (const sample of values) {
      const rules = this.#index.get(pointKey(instanceId, sample.nodeId, sample.serviceCode, sample.tagId));
      if (!rules) continue;
      for (const rule of rules) this.#assess(rule, sample, now);
    }
  }
  #assess(rule: PointRule, sample: RecordedValue, now: number): void {
    const memory = this.#mem(rule.id);
    let bad: boolean | null;
    if (rule.kind === 'stale') bad = false;
    else {
      const value = sample.quality === 'good' ? numeric(sample.value) : null;
      if (rule.kind === 'threshold') bad = value === null ? null : thresholdBad(rule, value, this.#state(rule.id).active === 1);
      else {
        const at = Number.isFinite(Date.parse(sample.at)) ? Date.parse(sample.at) : now;
        const previous = memory.previous;
        if (value !== null) memory.previous = { value, at };
        const rate = value === null || !previous ? null : ratePerMinute(previous, value, at);
        bad = rate === null ? null : rate > rule.ratePerMinute!;
      }
    }
    memory.last = { value: sample.value, quality: sample.quality, bad };
    this.#step(rule, bad, now, sample.value);
  }
  #step(rule: PointRule, bad: boolean | null, now: number, value: unknown): void {
    const memory = this.#mem(rule.id);
    const state = this.#state(rule.id);
    if (state.suppressed_until !== null && state.suppressed_until > now) { memory.candidate = undefined; return; }
    if (bad === null) { memory.candidate = undefined; return; }
    if (bad === (state.active === 1)) { memory.candidate = undefined; return; }
    if (!memory.candidate || memory.candidate.bad !== bad || memory.candidate.since > now) memory.candidate = { bad, since: now };
    const waitMs = (bad ? rule.delaySec : rule.recoverySec) * 1000;
    if (now - memory.candidate.since < waitMs) return;
    memory.candidate = undefined;
    this.#db.transaction(() => {
      if (bad) {
        const incidentId = randomUUID();
        this.#event(rule, 'triggered', incidentId, `${rule.name}：${conditionText(rule)}`, value);
        this.#saveState({ ...state, active: 1, incident_id: incidentId, triggered_at: now, acked_at: null, acked_by: null });
      } else {
        this.#event(rule, 'recovered', state.incident_id, `${rule.name}：已恢复正常`, value);
        this.#saveState({ ...state, active: 0, triggered_at: null, acked_at: null, acked_by: null });
      }
    })();
  }

  start(): void {
    if (this.#timer) return;
    this.#closed = false;
    this.#timer = setInterval(() => { void this.tick(); }, Math.max(1000, this.#deps.intervalMs ?? 5000));
    this.#timer.unref();
  }
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await Promise.all([this.#ticking, this.#draining]);
  }
  tick(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#ticking ??= (async () => {
      try { this.#scan(); } catch (error) { console.warn(`[alarms] 定时判定失败：${(error as Error).message}`); }
      await this.drain();
    })().finally(() => { this.#ticking = undefined; });
    return this.#ticking;
  }
  #scan(): void {
    const now = this.#now();
    const instances = new Set((this.#db.prepare('SELECT id FROM instance').all() as { id: string }[]).map((r) => r.id));
    for (const rules of this.#index.values()) {
      for (const rule of rules) {
        const state = this.#state(rule.id);
        if (state.suppressed_until !== null && state.suppressed_until <= now) {
          // 抑制到期：清掉标记，按最近一次的值重新判定
          this.#saveState({ ...state, suppressed_until: null, suppressed_by: null });
          const last = this.#memory.get(rule.id)?.last;
          if (last && rule.kind === 'threshold') this.#assess(rule, { nodeId: rule.nodeId, serviceCode: rule.serviceCode, tagId: rule.tagId, value: last.value, quality: last.quality, at: iso(now)! }, now);
          else if (last && rule.kind === 'rate') this.#step(rule, last.bad, now, last.value);
        }
        if (rule.kind === 'stale') {
          if (!instances.has(rule.instanceId)) continue;
          const tag = this.#db.prepare('SELECT last_value, last_at FROM field_tag WHERE instance_id = ? AND node_id = ? AND service_code = ? AND tag_id = ?')
            .get(rule.instanceId, rule.nodeId, rule.serviceCode, rule.tagId) as { last_value: string | null; last_at: string | null } | undefined;
          // Manager 停机期间收不到值不是设备的错：以本次启动时刻为下限
          const lastAt = Math.max(tag?.last_at ? Date.parse(tag.last_at) || 0 : 0, this.#startedAt);
          this.#step(rule, now - lastAt > rule.staleSec! * 1000, now, parseValue(tag?.last_value ?? null));
          continue;
        }
        const memory = this.#memory.get(rule.id);
        if (memory?.candidate) this.#step(rule, memory.candidate.bad, now, memory.last?.value);
      }
    }
    if (now - this.#lastPrune > 3600_000) { this.#lastPrune = now; this.#prune(now); }
  }
  #prune(now: number): void {
    const cutoff = now - (this.#deps.retentionDays ?? 90) * 86_400_000;
    this.#db.prepare("UPDATE point_alarm_event SET webhook = 'failed', last_error = ? WHERE webhook = 'pending' AND occurred_at < ?")
      .run('超过 24 小时未送达，已停止重试', now - WEBHOOK_GIVE_UP_MS);
    this.#db.prepare("DELETE FROM point_alarm_event WHERE webhook != 'pending' AND occurred_at < ?").run(cutoff);
    const max = this.#deps.maxEvents ?? 50_000;
    const count = (this.#db.prepare('SELECT COUNT(*) AS n FROM point_alarm_event').get() as { n: number }).n;
    if (count > max) this.#db.prepare("DELETE FROM point_alarm_event WHERE seq IN (SELECT seq FROM point_alarm_event WHERE webhook != 'pending' ORDER BY seq LIMIT ?)").run(count - max);
  }

  // ── 人工操作 ───────────────────────────────────────────────
  acknowledge(ruleId: string, actor: string, note = ''): PointAlarmEvent {
    if (typeof note !== 'string' || note.length > 200) throw new PointAlarmError('备注不超过 200 个字符');
    return this.#db.transaction(() => {
      const rule = this.rule(ruleId);
      if (!rule) throw new PointAlarmError('规则不存在', 404);
      const state = this.#state(ruleId);
      if (state.active !== 1) throw new PointAlarmError('这条规则当前没有告警，无需确认', 409);
      if (state.acked_at !== null) throw new PointAlarmError(`已由 ${state.acked_by} 确认`, 409);
      this.#saveState({ ...state, acked_at: this.#now(), acked_by: actor });
      const event = this.#event(rule, 'acknowledged', state.incident_id, `${rule.name}：${actor} 已确认${note.trim() ? `（${note.trim()}）` : ''}`, undefined, actor);
      recordAudit(this.#db, { actor, action: 'point-alarm-ack', target: rule.name, instanceId: rule.instanceId, detail: JSON.stringify({ ruleId, incidentId: state.incident_id, note: note.trim() }), result: 'ok' });
      return event;
    })();
  }
  /** minutes 为 0 表示取消抑制 */
  suppress(ruleId: string, minutes: unknown, actor: string): PointAlarmEvent {
    if (!Number.isInteger(minutes) || (minutes as number) < 0 || (minutes as number) > 7 * 24 * 60) throw new PointAlarmError('抑制时长必须是 0—10080 分钟的整数');
    const result = this.#db.transaction(() => {
      const rule = this.rule(ruleId);
      if (!rule) throw new PointAlarmError('规则不存在', 404);
      const state = this.#state(ruleId), now = this.#now();
      let event: PointAlarmEvent;
      if (minutes === 0) {
        if (state.suppressed_until === null || state.suppressed_until <= now) throw new PointAlarmError('这条规则当前没有被抑制', 409);
        this.#saveState({ ...state, suppressed_until: null, suppressed_by: null });
        event = this.#event(rule, 'unsuppressed', state.incident_id, `${rule.name}：${actor} 取消了抑制`, undefined, actor);
      } else {
        const until = now + (minutes as number) * 60_000;
        this.#saveState({ ...state, suppressed_until: until, suppressed_by: actor });
        event = this.#event(rule, 'suppressed', state.incident_id, `${rule.name}：${actor} 抑制到 ${iso(until)}`, undefined, actor);
      }
      recordAudit(this.#db, { actor, action: 'point-alarm-suppress', target: rule.name, instanceId: rule.instanceId, detail: JSON.stringify({ ruleId, minutes }), result: 'ok' });
      return event;
    })();
    this.#mem(ruleId).candidate = undefined;
    if (minutes === 0) {
      // 取消抑制立即按最近的值判定，而不是等下一次采样
      const rule = this.rule(ruleId)!, last = this.#memory.get(ruleId)?.last, now = this.#now();
      if (last && rule.enabled && rule.kind === 'threshold') this.#assess(rule, { nodeId: rule.nodeId, serviceCode: rule.serviceCode, tagId: rule.tagId, value: last.value, quality: last.quality, at: iso(now)! }, now);
      else if (last && rule.enabled && rule.kind === 'rate') this.#step(rule, last.bad, now, last.value);
    }
    return result;
  }

  // ── 读取 ───────────────────────────────────────────────────
  alarms(visible: (instanceId: string) => boolean = () => true): PointAlarmView[] {
    const rows = this.#db.prepare(`SELECT r.*, s.active, s.incident_id, s.triggered_at, s.acked_at, s.acked_by, s.suppressed_until,
        t.last_value AS tag_value, t.last_at AS tag_at
      FROM point_rule r LEFT JOIN point_alarm_state s ON s.rule_id = r.id
      LEFT JOIN field_tag t ON t.instance_id = r.instance_id AND t.node_id = r.node_id AND t.service_code = r.service_code AND t.tag_id = r.tag_id
      ORDER BY s.active DESC, s.triggered_at DESC, r.name`).all() as Array<RuleRow & Partial<StateRow> & { tag_value: string | null; tag_at: string | null }>;
    const now = this.#now();
    return rows.filter((r) => visible(r.instance_id)).map((r) => {
      const active = r.active === 1, candidate = this.#memory.get(r.id)?.candidate;
      return {
        ruleId: r.id, ruleName: r.name, instanceId: r.instance_id, nodeId: r.node_id, serviceCode: r.service_code, tagId: r.tag_id,
        kind: r.kind, severity: r.severity, enabled: r.enabled === 1,
        status: active ? 'active' : candidate?.bad && r.enabled === 1 ? 'pending' : 'normal',
        incidentId: active ? r.incident_id ?? null : null, triggeredAt: active ? iso(r.triggered_at) : null,
        acknowledgedAt: active ? iso(r.acked_at) : null, acknowledgedBy: active ? r.acked_by ?? null : null,
        suppressedUntil: r.suppressed_until && r.suppressed_until > now ? iso(r.suppressed_until) : null,
        lastValue: parseValue(r.tag_value), lastAt: r.tag_at,
      } satisfies PointAlarmView;
    });
  }
  activeCount(visible: (instanceId: string) => boolean = () => true): { active: number; unacknowledged: number } {
    const rows = this.#db.prepare('SELECT r.instance_id, s.acked_at FROM point_alarm_state s JOIN point_rule r ON r.id = s.rule_id WHERE s.active = 1').all() as { instance_id: string; acked_at: number | null }[];
    const mine = rows.filter((r) => visible(r.instance_id));
    return { active: mine.length, unacknowledged: mine.filter((r) => r.acked_at === null).length };
  }
  events(options: { limit?: number; before?: number | undefined; instanceId?: string | undefined; visible?: (instanceId: string) => boolean } = {}): { items: PointAlarmEvent[]; nextCursor: number | null } {
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new PointAlarmError('事件分页参数不正确');
    if (options.before !== undefined && (!Number.isSafeInteger(options.before) || options.before < 1)) throw new PointAlarmError('事件分页参数不正确');
    const visible = options.visible ?? (() => true);
    const items: PointAlarmEvent[] = [];
    let cursor = options.before ?? Number.MAX_SAFE_INTEGER, exhausted = false;
    // 按可见性过滤后仍要凑满一页：一次多取一些，最多翻 10 轮，避免被大量不可见事件拖住
    for (let round = 0; round < 10 && items.length < limit && !exhausted; round++) {
      const rows = (options.instanceId
        ? this.#db.prepare('SELECT * FROM point_alarm_event WHERE instance_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?').all(options.instanceId, cursor, limit * 2)
        : this.#db.prepare('SELECT * FROM point_alarm_event WHERE seq < ? ORDER BY seq DESC LIMIT ?').all(cursor, limit * 2)) as EventRow[];
      if (rows.length < limit * 2) exhausted = true;
      for (const row of rows) {
        cursor = row.seq;
        if (!visible(row.instance_id)) continue;
        items.push(mapEvent(row));
        if (items.length === limit) break;
      }
    }
    // 翻满 10 轮仍未凑满一页时也给出游标：后面可能还有可见事件
    return { items, nextCursor: exhausted && items.length < limit ? null : cursor };
  }

  // ── Webhook ────────────────────────────────────────────────
  webhook(): WebhookView {
    const row = this.#webhookRow();
    const counts = this.#db.prepare(`SELECT SUM(webhook = 'pending') AS pending, SUM(webhook = 'failed') AS failed,
      MAX(delivered_at) AS delivered FROM point_alarm_event`).get() as { pending: number | null; failed: number | null; delivered: number | null };
    const last = this.#db.prepare("SELECT last_error FROM point_alarm_event WHERE last_error != '' AND webhook IN ('pending', 'failed') ORDER BY seq DESC LIMIT 1").get() as { last_error: string } | undefined;
    return {
      revision: row.revision, enabled: row.enabled === 1, url: row.url, secretSet: row.secret_enc !== '',
      updatedBy: row.updated_by, updatedAt: iso(row.updated_at),
      pending: counts.pending ?? 0, failed: counts.failed ?? 0, lastError: last?.last_error ?? '', lastDeliveredAt: iso(counts.delivered),
    };
  }
  saveWebhook(input: unknown, actor: string): WebhookView {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new PointAlarmError('Webhook 设置必须是对象');
    const body = input as Record<string, unknown>;
    const unknownKey = Object.keys(body).find((key) => !['revision', 'enabled', 'url', 'secret'].includes(key));
    if (unknownKey) throw new PointAlarmError('Webhook 设置包含未知字段');
    if (typeof body['enabled'] !== 'boolean') throw new PointAlarmError('启用状态必须是布尔值');
    const enabled = body['enabled'], url = typeof body['url'] === 'string' ? body['url'].trim() : body['url'];
    if (enabled || url !== '') {
      const parsed = validateWebhookUrl(url);
      const literal = parsed.hostname.replace(/^\[|\]$/g, '');
      const reason = isIP(literal) ? this.#policy(literal) : null;
      if (reason) throw new PointAlarmError(reason);
    }
    const secret = body['secret'];
    if (secret !== undefined && (typeof secret !== 'string' || secret.length < SECRET_MIN || secret.length > SECRET_MAX || /\s/.test(secret))) {
      throw new PointAlarmError(`签名密钥须为 ${SECRET_MIN}—${SECRET_MAX} 个非空白字符`);
    }
    return this.#db.transaction(() => {
      const before = this.#webhookRow();
      if (body['revision'] !== before.revision) throw new PointAlarmError('Webhook 设置已被其他管理员修改，请刷新后重新保存', 409);
      const secretEnc = typeof secret === 'string' ? encryptSecret(secret, this.#deps.key) : before.secret_enc;
      if (enabled && secretEnc === '') throw new PointAlarmError('启用前请设置签名密钥');
      this.#db.prepare('UPDATE alarm_webhook SET enabled = ?, url = ?, secret_enc = ?, revision = revision + 1, updated_by = ?, updated_at = ? WHERE id = 1')
        .run(enabled ? 1 : 0, url as string, secretEnc, actor, this.#now());
      recordAudit(this.#db, {
        actor, action: 'alarm-webhook-update', target: redactUrl(url as string) || 'webhook',
        detail: JSON.stringify({ before: { enabled: before.enabled === 1, url: redactUrl(before.url) }, after: { enabled, url: redactUrl(url as string) }, secretChanged: typeof secret === 'string' }),
        result: 'ok',
      });
      return this.webhook();
    })();
  }
  async testWebhook(actor: string): Promise<DeliveryResult> {
    const row = this.#webhookRow();
    if (!row.url || !row.secret_enc) throw new PointAlarmError('请先保存 Webhook 地址和签名密钥');
    const id = randomUUID();
    const result = await (this.#deps.send ?? deliver)(row.url, decryptSecret(row.secret_enc, this.#deps.key), {
      type: 'thinglinks.point-alarm', id, phase: 'test', message: '测试事件：仅验证接收方与签名，不代表现场有告警', occurredAt: iso(this.#now()),
    }, { policy: this.#policy, eventId: id, userAgent: `ThingLinks-Edge/${VERSION}` });
    recordAudit(this.#db, { actor, action: 'alarm-webhook-test', target: redactUrl(row.url), detail: JSON.stringify({ status: result.status ?? null, error: result.error ?? '' }), result: result.ok ? 'ok' : 'fail' });
    return result;
  }
  /** 按顺序逐条发：前一条没送达，后面的不越过它 —— 接收方看到的先后与现场一致 */
  drain(): Promise<void> {
    this.#draining ??= this.#drain().catch((error) => { console.warn(`[alarms] Webhook 投递失败：${(error as Error).message}`); })
      .finally(() => { this.#draining = undefined; });
    return this.#draining;
  }
  async #drain(): Promise<void> {
    for (let sent = 0; sent < 50 && !this.#closed; sent++) {
      const config = this.#webhookRow();
      if (config.enabled !== 1 || !config.url || !config.secret_enc) return;
      const row = this.#db.prepare("SELECT * FROM point_alarm_event WHERE webhook = 'pending' ORDER BY seq LIMIT 1").get() as EventRow | undefined;
      const now = this.#now();
      if (!row || row.next_attempt > now) return;
      if (now - row.occurred_at > WEBHOOK_GIVE_UP_MS) {
        this.#db.prepare("UPDATE point_alarm_event SET webhook = 'failed', last_error = ? WHERE seq = ?").run('超过 24 小时未送达，已停止重试', row.seq);
        continue;
      }
      const event = mapEvent(row);
      const payload = {
        type: 'thinglinks.point-alarm', id: event.id, incidentId: event.incidentId, phase: event.phase, severity: event.severity,
        rule: { id: event.ruleId, name: event.ruleName },
        point: { instanceId: event.instanceId, nodeId: event.nodeId, serviceCode: event.serviceCode, tagId: event.tagId },
        value: event.value, message: event.message, actor: event.actor || undefined, occurredAt: event.occurredAt,
      };
      const result = await (this.#deps.send ?? deliver)(config.url, decryptSecret(config.secret_enc, this.#deps.key), payload,
        { policy: this.#policy, eventId: event.id, userAgent: `ThingLinks-Edge/${VERSION}` });
      const done = this.#now();
      if (result.ok) {
        this.#db.prepare("UPDATE point_alarm_event SET webhook = 'delivered', attempts = attempts + 1, last_error = '', delivered_at = ? WHERE seq = ?").run(done, row.seq);
      } else {
        this.#db.prepare('UPDATE point_alarm_event SET attempts = attempts + 1, last_error = ?, next_attempt = ? WHERE seq = ?')
          .run((result.error ?? '投递失败').slice(0, 200), done + Math.min(3600_000, 5000 * 2 ** Math.min(row.attempts, 10)), row.seq);
        return;
      }
    }
  }
}

