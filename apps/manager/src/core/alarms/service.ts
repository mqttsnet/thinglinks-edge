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
 *
 * 异常检测（anomaly）规则没有阈值，每条规则一个 PointModel（anomaly.ts）：
 *   - 告警中、待触发、抑制期间不学习，免得把故障学成常态；
 *   - 学到的基线每小时最多写一次库，关停时补写；重启后突变窗口用点位历史补齐；
 *   - 只改名称、级别、灵敏度、检测器时保留基线；换了点位或类型就从头学；也可手动「重新学习」。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { recordAudit, type Db } from '../db.ts';
import { decryptSecret, encryptSecret } from '../auth/crypto.ts';
import { VERSION } from '../version.ts';
import type { RecordedValue } from '../edge/registry.ts';
import { conditionText, numeric, ratePerMinute, thresholdBad, validateRule } from './rules.ts';
import { ANOMALY_DETECTORS, PointModel, WINDOW, parseBaseline, systemClock, type AnomalyVerdict, type LocalClock } from './anomaly.ts';
import { defaultAddressPolicy, deliver, redactUrl, validateWebhookUrl, type AddressPolicy, type DeliveryResult } from './webhook.ts';
import {
  PointAlarmError,
  type AlarmPhase, type AnomalyDetail, type AnomalyStatus, type PointAlarmEvent, type PointAlarmView, type PointRule, type WebhookView,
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
  /** 异常检测规则另计上限：每条都常驻一个模型 */
  maxAnomalyRules?: number;
  /** 分日、分钟点用的本地时钟；默认进程时区 */
  clock?: LocalClock;
  maxEvents?: number;
  retentionDays?: number;
}

interface RuleRow {
  id: string; name: string; enabled: number; instance_id: string; node_id: string; service_code: string; tag_id: string;
  kind: PointRule['kind']; operator: PointRule['operator']; threshold: number | null; deadband: number;
  rate_per_min: number | null; stale_sec: number | null; sensitivity: PointRule['sensitivity']; detectors: string | null; delay_sec: number; recovery_sec: number; severity: PointRule['severity'];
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
  last_error: string; delivered_at: number | null; anomaly: string | null;
}
interface WebhookRow { enabled: number; url: string; secret_enc: string; revision: number; updated_by: string; updated_at: number | null }
interface Memory {
  candidate?: { bad: boolean; since: number } | undefined;
  previous?: { value: number; at: number } | undefined;
  last?: { value: unknown; quality: string; bad: boolean | null } | undefined;
  /** 异常检测最近一次判为异常时的说明，触发事件用 */
  verdict?: AnomalyVerdict | undefined;
}
interface ModelEntry {
  model: PointModel;
  savedAt: number;
  /** 本次加载后收到的第一个样本时刻：卡死计时不往前算到 Manager 停机期间 */
  since: number | null;
}

const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
const pointKey = (instanceId: string, nodeId: string, serviceCode: string, tagId: string) => `${instanceId}\u0000${nodeId}\u0000${serviceCode}\u0000${tagId}`;
const WEBHOOK_GIVE_UP_MS = 24 * 3600_000;
const BASELINE_SAVE_MS = 3600_000;
/** 单次「为设备开启异常检测」最多建多少条 */
export const BULK_ANOMALY_MAX = 200;
const SECRET_MIN = 16;
const SECRET_MAX = 256;

function parseDetectors(text: string | null): PointRule['detectors'] {
  if (text === null) return null;
  try {
    const list = JSON.parse(text) as unknown;
    return Array.isArray(list) ? ANOMALY_DETECTORS.filter((d) => list.includes(d)) : null;
  } catch { return null; }
}
function parseAnomaly(text: string | null): AnomalyDetail | null {
  if (text === null) return null;
  try { return JSON.parse(text) as AnomalyDetail; } catch { return null; }
}
function mapRule(r: RuleRow): PointRule {
  return {
    id: r.id, name: r.name, enabled: r.enabled === 1, instanceId: r.instance_id, nodeId: r.node_id, serviceCode: r.service_code, tagId: r.tag_id,
    kind: r.kind, operator: r.operator, threshold: r.threshold, deadband: r.deadband, ratePerMinute: r.rate_per_min, staleSec: r.stale_sec,
    sensitivity: r.sensitivity ?? null, detectors: parseDetectors(r.detectors),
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
    actor: r.actor, occurredAt: iso(r.occurred_at)!, anomaly: parseAnomaly(r.anomaly), webhook: r.webhook, attempts: r.attempts, lastError: r.last_error, deliveredAt: iso(r.delivered_at),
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
  #models = new Map<string, ModelEntry>();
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
    for (const [id, entry] of this.#models) {
      if (live.has(id)) continue;
      this.#saveBaseline(id, entry);
      this.#models.delete(id);
    }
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
  #event(rule: PointRule, phase: AlarmPhase, incidentId: string, message: string, value: unknown, actor = '', anomaly: AnomalyDetail | null = null): PointAlarmEvent {
    const now = this.#now(), id = randomUUID(), webhook = this.#webhookRow().enabled === 1 ? 'pending' : 'none';
    const info = this.#db.prepare(`INSERT INTO point_alarm_event(id, incident_id, rule_id, rule_name, instance_id, node_id, service_code, tag_id,
      severity, phase, message, value, actor, occurred_at, webhook, anomaly) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, incidentId, rule.id, rule.name, rule.instanceId, rule.nodeId, rule.serviceCode, rule.tagId, rule.severity, phase,
      message.slice(0, 300), valueText(value), actor, now, webhook, anomaly ? JSON.stringify(anomaly) : null);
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
  /** 阈值类规则与异常检测规则分开计数：后者每条常驻一个模型，上限单独控制 */
  #assertRoom(kind: PointRule['kind'], adding = 1): void {
    const anomaly = kind === 'anomaly';
    const max = anomaly ? this.#deps.maxAnomalyRules ?? 1000 : this.#deps.maxRules ?? 1000;
    const count = (this.#db.prepare(`SELECT COUNT(*) AS n FROM point_rule WHERE kind ${anomaly ? '=' : '!='} 'anomaly'`).get() as { n: number }).n;
    if (count + adding > max) throw new PointAlarmError(`${anomaly ? '异常检测规则' : '规则'}数量已达上限（${max}）`, 409);
  }
  #insertRule(rule: ReturnType<typeof validateRule>, actor: string): PointRule {
    const id = randomBytes(8).toString('hex'), now = this.#now();
    this.#db.prepare(`INSERT INTO point_rule(id, name, enabled, instance_id, node_id, service_code, tag_id, kind, operator, threshold, deadband,
      rate_per_min, stale_sec, sensitivity, detectors, delay_sec, recovery_sec, severity, revision, created_by, created_at, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`).run(
      id, rule.name, rule.enabled ? 1 : 0, rule.instanceId, rule.nodeId, rule.serviceCode, rule.tagId, rule.kind, rule.operator, rule.threshold,
      rule.deadband, rule.ratePerMinute, rule.staleSec, rule.sensitivity, rule.detectors ? JSON.stringify(rule.detectors) : null,
      rule.delaySec, rule.recoverySec, rule.severity, actor, now, actor, now);
    return this.rule(id)!;
  }
  createRule(input: unknown, actor: string): PointRule {
    const rule = validateRule(input);
    this.#assertInstance(rule.instanceId);
    const created = this.#db.transaction(() => {
      this.#assertRoom(rule.kind);
      const saved = this.#insertRule(rule, actor);
      recordAudit(this.#db, { actor, action: 'point-rule-create', target: saved.name, instanceId: saved.instanceId, detail: JSON.stringify({ rule: saved }), result: 'ok' });
      return saved;
    })();
    this.#reindex();
    return created;
  }

  /**
   * 为一台设备的数值点位批量开启异常检测：每个点位一条规则，已有异常检测规则的点位跳过。
   * 只认当前值是数字的点位 —— 开关量、字符串学不出东西，建了也只会一直显示「不适用」。
   */
  enableAnomaly(input: unknown, actor: string): { created: PointRule[]; skipped: Array<{ tagId: string; serviceCode: string; reason: string }> } {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new PointAlarmError('请求体必须是对象');
    const body = input as Record<string, unknown>;
    const allowed = ['instanceId', 'nodeId', 'serviceCode', 'tagIds', 'sensitivity', 'detectors', 'severity', 'delaySec', 'recoverySec'];
    if (Object.keys(body).some((key) => !allowed.includes(key))) throw new PointAlarmError('批量开启包含未知字段');
    const tagIds = body['tagIds'];
    if (tagIds !== undefined && (!Array.isArray(tagIds) || tagIds.length === 0 || tagIds.length > BULK_ANOMALY_MAX || tagIds.some((t) => typeof t !== 'string'))) {
      throw new PointAlarmError(`tagIds 须为 1—${BULK_ANOMALY_MAX} 个点位编号`);
    }
    const serviceCode = body['serviceCode'];
    if (serviceCode !== undefined && typeof serviceCode !== 'string') throw new PointAlarmError('服务编码无效');
    // 借规则校验把设备、灵敏度、检测器、级别一次验完；点位编号逐个再验
    const template = validateRule({
      name: '异常检测', enabled: true, instanceId: body['instanceId'], nodeId: body['nodeId'], serviceCode: serviceCode ?? '', tagId: 'x',
      kind: 'anomaly', sensitivity: body['sensitivity'], detectors: body['detectors'], severity: body['severity'] ?? 'warning',
      delaySec: body['delaySec'], recoverySec: body['recoverySec'],
    });
    this.#assertInstance(template.instanceId);
    const tags = this.#db.prepare(`SELECT service_code, tag_id, name, last_value FROM field_tag WHERE instance_id = ? AND node_id = ?
      ${serviceCode === undefined ? '' : 'AND service_code = ?'} ORDER BY service_code, tag_id`)
      .all(...[template.instanceId, template.nodeId, ...(serviceCode === undefined ? [] : [serviceCode])]) as Array<{ service_code: string; tag_id: string; name: string; last_value: string | null }>;
    const wanted = tagIds === undefined ? null : new Set(tagIds as string[]);
    const picked = wanted ? tags.filter((t) => wanted.has(t.tag_id)) : tags;
    const skipped: Array<{ tagId: string; serviceCode: string; reason: string }> = [];
    if (wanted) for (const id of wanted) if (!tags.some((t) => t.tag_id === id)) skipped.push({ tagId: id, serviceCode: serviceCode ?? '', reason: '设备上没有这个点位' });
    const result = this.#db.transaction(() => {
      const existing = new Set((this.#db.prepare("SELECT service_code, tag_id FROM point_rule WHERE kind = 'anomaly' AND instance_id = ? AND node_id = ?")
        .all(template.instanceId, template.nodeId) as Array<{ service_code: string; tag_id: string }>).map((r) => `${r.service_code}\u0000${r.tag_id}`));
      const todo: Array<ReturnType<typeof validateRule>> = [];
      for (const tag of picked) {
        const value = parseValue(tag.last_value);
        if (existing.has(`${tag.service_code}\u0000${tag.tag_id}`)) { skipped.push({ tagId: tag.tag_id, serviceCode: tag.service_code, reason: '已有异常检测规则' }); continue; }
        if (typeof value !== 'number' || !Number.isFinite(value)) { skipped.push({ tagId: tag.tag_id, serviceCode: tag.service_code, reason: '不是数值点位' }); continue; }
        todo.push(validateRule({
          name: `${(tag.name || tag.tag_id).slice(0, 50)} 异常检测`, enabled: true, instanceId: template.instanceId, nodeId: template.nodeId,
          serviceCode: tag.service_code, tagId: tag.tag_id, kind: 'anomaly', sensitivity: template.sensitivity, detectors: template.detectors,
          severity: template.severity, delaySec: template.delaySec, recoverySec: template.recoverySec,
        }));
      }
      if (todo.length > BULK_ANOMALY_MAX) throw new PointAlarmError(`一次最多开启 ${BULK_ANOMALY_MAX} 个点位，请用 tagIds 分批`);
      if (todo.length) this.#assertRoom('anomaly', todo.length);
      const created = todo.map((rule) => this.#insertRule(rule, actor));
      if (created.length) {
        recordAudit(this.#db, {
          actor, action: 'point-rule-anomaly-bulk', target: template.nodeId, instanceId: template.instanceId,
          detail: JSON.stringify({ created: created.map((r) => ({ id: r.id, serviceCode: r.serviceCode, tagId: r.tagId })), sensitivity: template.sensitivity, detectors: template.detectors, skipped: skipped.length }),
          result: 'ok',
        });
      }
      return { created, skipped };
    })();
    this.#reindex();
    return result;
  }
  updateRule(id: string, input: unknown, actor: string): PointRule {
    const body = input && typeof input === 'object' && !Array.isArray(input) ? { ...(input as Record<string, unknown>) } : input;
    const revision = (body as Record<string, unknown> | undefined)?.['revision'];
    if (body && typeof body === 'object') delete (body as Record<string, unknown>)['revision'];
    const next = validateRule(body);
    this.#assertInstance(next.instanceId);
    let keepBaseline = false;
    const updated = this.#db.transaction(() => {
      const before = this.rule(id);
      if (!before) throw new PointAlarmError('规则不存在', 404);
      if (revision !== before.revision) throw new PointAlarmError('规则已被其他人修改，请刷新后重试', 409);
      if ((before.kind === 'anomaly') !== (next.kind === 'anomaly')) this.#assertRoom(next.kind);
      this.#closeIncident(before, '规则已修改，原告警关闭，按新条件重新判定', actor);
      this.#db.prepare(`UPDATE point_rule SET name = ?, enabled = ?, instance_id = ?, node_id = ?, service_code = ?, tag_id = ?, kind = ?, operator = ?,
        threshold = ?, deadband = ?, rate_per_min = ?, stale_sec = ?, sensitivity = ?, detectors = ?, delay_sec = ?, recovery_sec = ?, severity = ?,
        revision = revision + 1, updated_by = ?, updated_at = ? WHERE id = ?`).run(
        next.name, next.enabled ? 1 : 0, next.instanceId, next.nodeId, next.serviceCode, next.tagId, next.kind, next.operator, next.threshold,
        next.deadband, next.ratePerMinute, next.staleSec, next.sensitivity, next.detectors ? JSON.stringify(next.detectors) : null,
        next.delaySec, next.recoverySec, next.severity, actor, this.#now(), id);
      this.#db.prepare('DELETE FROM point_alarm_state WHERE rule_id = ?').run(id);
      // 学到的是点位本身的样子，与灵敏度、检测器、名称无关；换了点位或不再是异常检测才丢
      keepBaseline = before.kind === 'anomaly' && next.kind === 'anomaly' && before.instanceId === next.instanceId
        && before.nodeId === next.nodeId && before.serviceCode === next.serviceCode && before.tagId === next.tagId;
      if (!keepBaseline) this.#db.prepare('DELETE FROM point_baseline WHERE rule_id = ?').run(id);
      const after = this.rule(id)!;
      recordAudit(this.#db, { actor, action: 'point-rule-update', target: after.name, instanceId: after.instanceId, detail: JSON.stringify({ before, after, baselineKept: keepBaseline }), result: 'ok' });
      return after;
    })();
    this.#memory.delete(id);
    if (!keepBaseline) this.#models.delete(id);
    this.#reindex();
    return updated;
  }
  /** 工艺、量程、安装位置变了之后丢掉学到的基线从头学；正在进行的告警以 cleared 关闭 */
  relearn(id: string, actor: string): PointRule {
    const rule = this.#db.transaction(() => {
      const before = this.rule(id);
      if (!before) throw new PointAlarmError('规则不存在', 404);
      if (before.kind !== 'anomaly') throw new PointAlarmError('只有异常检测规则需要学习', 409);
      this.#closeIncident(before, '已重新学习，原告警关闭', actor);
      this.#db.prepare('DELETE FROM point_baseline WHERE rule_id = ?').run(id);
      this.#db.prepare('UPDATE point_alarm_state SET active = 0, triggered_at = NULL, acked_at = NULL, acked_by = NULL WHERE rule_id = ?').run(id);
      recordAudit(this.#db, { actor, action: 'point-rule-relearn', target: before.name, instanceId: before.instanceId, detail: JSON.stringify({ ruleId: id }), result: 'ok' });
      return before;
    })();
    this.#models.delete(id);
    this.#memory.delete(id);
    return rule;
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
    this.#models.delete(id);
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
    else if (rule.kind === 'anomaly') {
      const value = sample.quality === 'good' ? numeric(sample.value) : null;
      const at = Number.isFinite(Date.parse(sample.at)) ? Date.parse(sample.at) : now;
      const state = this.#state(rule.id);
      const learn = state.active !== 1 && memory.candidate?.bad !== true && !(state.suppressed_until !== null && state.suppressed_until > now);
      const entry = this.#model(rule, at);
      if (value !== null && entry.since === null) entry.since = at;
      const verdict = entry.model.observe(at, value, {
        learn, detectors: rule.detectors ?? ANOMALY_DETECTORS, sensitivity: rule.sensitivity ?? 'medium', since: entry.since ?? at,
      });
      bad = verdict.bad;
      if (verdict.bad) memory.verdict = verdict;
    } else {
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
        const incidentId = randomUUID(), verdict = rule.kind === 'anomaly' ? memory.verdict : undefined;
        const detail: AnomalyDetail | null = verdict?.detector
          ? { detector: verdict.detector, expected: verdict.expected ?? null, score: verdict.score ?? null } : null;
        this.#event(rule, 'triggered', incidentId, `${rule.name}：${verdict?.message ?? conditionText(rule)}`, value, '', detail);
        this.#saveState({ ...state, active: 1, incident_id: incidentId, triggered_at: now, acked_at: null, acked_by: null });
      } else {
        this.#event(rule, 'recovered', state.incident_id, `${rule.name}：已恢复正常`, value);
        this.#saveState({ ...state, active: 0, triggered_at: null, acked_at: null, acked_by: null });
        memory.verdict = undefined;
      }
    })();
  }

  /** 取（必要时加载）规则的模型。突变窗口用点位历史里这一刻之前的最近样本补齐 */
  #model(rule: PointRule, at: number): ModelEntry {
    let entry = this.#models.get(rule.id);
    if (entry) return entry;
    const row = this.#db.prepare('SELECT baseline FROM point_baseline WHERE rule_id = ?').get(rule.id) as { baseline: string } | undefined;
    const model = new PointModel(parseBaseline(row?.baseline, at), this.#deps.clock ?? systemClock);
    const history = this.#db.prepare(`SELECT at, value FROM field_value_history WHERE instance_id = ? AND node_id = ? AND service_code = ? AND tag_id = ?
      AND quality = 'good' AND at < ? ORDER BY at DESC LIMIT ?`).all(rule.instanceId, rule.nodeId, rule.serviceCode, rule.tagId, new Date(at).toISOString(), WINDOW + 1) as Array<{ at: string; value: string | null }>;
    model.warm(history.reverse().map((h) => ({ at: Date.parse(h.at), value: numeric(parseValue(h.value)) ?? Number.NaN })));
    entry = { model, savedAt: this.#now(), since: null };
    this.#models.set(rule.id, entry);
    return entry;
  }
  #saveBaseline(ruleId: string, entry: ModelEntry): void {
    if (!entry.model.dirty) return;
    const now = this.#now();
    // 规则可能已被删除：INSERT … SELECT 让外键不满足时什么也不写，而不是抛错
    this.#db.prepare(`INSERT INTO point_baseline(rule_id, baseline, updated_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM point_rule WHERE id = ?)
      ON CONFLICT(rule_id) DO UPDATE SET baseline = excluded.baseline, updated_at = excluded.updated_at`).run(ruleId, JSON.stringify(entry.model.baseline), now, ruleId);
    entry.model.dirty = false;
    entry.savedAt = now;
  }
  /** 把学到的基线写回库。force 用于关停；平时每条规则每小时最多写一次 */
  saveBaselines(force = false): void {
    const now = this.#now();
    const due = [...this.#models].filter(([, entry]) => entry.model.dirty && (force || now - entry.savedAt >= BASELINE_SAVE_MS));
    if (due.length) this.#db.transaction(() => { for (const [id, entry] of due) this.#saveBaseline(id, entry); })();
  }
  /** 异常检测规则此刻的学习状态；没学过任何样本时为 null */
  anomalyStatus(rule: PointRule): AnomalyStatus | null {
    if (rule.kind !== 'anomaly') return null;
    let model = this.#models.get(rule.id)?.model;
    if (!model) {
      const row = this.#db.prepare('SELECT baseline FROM point_baseline WHERE rule_id = ?').get(rule.id) as { baseline: string } | undefined;
      if (!row) return null;
      model = new PointModel(parseBaseline(row.baseline, this.#now()), this.#deps.clock ?? systemClock);
    }
    const b = model.baseline;
    if (b.samples === 0 && b.lastAt === null) return null;
    // 按最近一个样本的时刻看：回放、补传的数据也能看到「学到哪儿了」
    const at = b.lastAt ?? this.#now();
    const ready = model.readiness(at), band = model.envelope(at, rule.sensitivity ?? 'medium');
    return {
      pointClass: ready.pointClass, learnedSince: iso(b.startedAt)!, learnedDays: ready.learnedDays,
      ready: { spike: ready.spike, stuck: ready.stuck, profile: ready.profile },
      band: band && rule.detectors?.includes('profile') ? { low: band.low, high: band.high } : null,
    };
  }
  /** 只读的基线摘要（MCP 等用）：不暴露原始 JSON，给人和 Agent 能直接读懂的几项 */
  baselineSummary(rule: PointRule): (AnomalyStatus & { samples: number; lastAt: string | null; hours: Array<{ hour: number; low: number; high: number } | null> }) | null {
    const status = this.anomalyStatus(rule);
    if (!status) return null;
    const clock = this.#deps.clock ?? systemClock;
    const model = this.#models.get(rule.id)?.model ?? new PointModel(parseBaseline(
      (this.#db.prepare('SELECT baseline FROM point_baseline WHERE rule_id = ?').get(rule.id) as { baseline: string }).baseline, this.#now()), clock);
    const b = model.baseline, at = b.lastAt ?? this.#now();
    // 往回数 24 个钟点，各取一次正常范围，按本地钟点排好
    const hours: Array<{ hour: number; low: number; high: number } | null> = new Array(24).fill(null);
    for (let k = 0; k < 24; k++) {
      const t = at - k * 3600_000, band = model.envelope(t, rule.sensitivity ?? 'medium');
      if (band) hours[clock(t).hour] = { hour: clock(t).hour, low: band.low, high: band.high };
    }
    return { ...status, samples: b.samples, lastAt: iso(b.lastAt), hours };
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
    try { this.saveBaselines(true); } catch (error) { console.warn(`[alarms] 保存异常检测基线失败：${(error as Error).message}`); }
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
          else if (last && (rule.kind === 'rate' || rule.kind === 'anomaly')) this.#step(rule, last.bad, now, last.value);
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
    this.saveBaselines();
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
      else if (last && rule.enabled && (rule.kind === 'rate' || rule.kind === 'anomaly')) this.#step(rule, last.bad, now, last.value);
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
        ...(r.kind === 'anomaly' ? { anomaly: this.anomalyStatus(mapRule(r)) } : {}),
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
        // 只有异常检测的触发事件带：哪种异常、正常范围、超出程度。原有字段不变，老接收方不受影响
        ...(event.anomaly ? { anomaly: event.anomaly } : {}),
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

