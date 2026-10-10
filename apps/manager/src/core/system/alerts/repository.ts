import { randomUUID } from 'node:crypto';
import { recordAudit, type Db } from '../../db.ts';
import { AlertError, DEFAULT_ALERT_CONFIG, type AlertCloudTarget, type AlertConfig, type AlertEvent, type AlertKind } from './types.ts';

interface EventRow {
  id: string; incident_id: string; kind: AlertKind; source: string; phase: AlertEvent['phase']; message: string;
  occurred_at: number; delivery: AlertEvent['delivery']; target_json: string | null;
  attempts: number; last_error: string; published_at: number | null;
}
interface StateRow { active: number; incident_id: string; candidate: number | null; candidate_since: number | null }
export interface Observation { key: string; kind: AlertKind; source: string; bad: boolean | null; message: string; delayMs: number }
const mapEvent = (r: EventRow): AlertEvent => ({ id: r.id, incidentId: r.incident_id, kind: r.kind, source: r.source, phase: r.phase, message: r.message, occurredAt: new Date(r.occurred_at).toISOString(), delivery: r.delivery, attempts: r.attempts, lastError: r.last_error, publishedAt: r.published_at === null ? null : new Date(r.published_at).toISOString() });
export const alertTarget = (config: AlertConfig): AlertCloudTarget | null => config.cloud.enabled && config.destination ? { mapping: config.cloud, destination: config.destination } : null;

/** SQLite transactions keep the incident transition, durable delivery record and configuration audit in agreement. */
export class AlertsRepository {
  #db: Db;
  #maxEvents: number;
  constructor(db: Db, maxEvents = 10_000) { this.#db = db; this.#maxEvents = maxEvents; }

  config(): AlertConfig {
    const row = this.#db.prepare('SELECT config_json FROM system_alert_config WHERE id=1').get() as { config_json: string } | undefined;
    return row ? JSON.parse(row.config_json) as AlertConfig : structuredClone(DEFAULT_ALERT_CONFIG);
  }

  save(next: AlertConfig, expected: number, actor: string, now: number): AlertConfig {
    return this.#db.transaction(() => {
      const previous = this.config();
      if (previous.revision !== expected) throw new AlertError('设置已被其他管理员修改，请刷新后重新保存', 409);
      const saved = { ...next, revision: expected + 1, updatedAt: new Date(now).toISOString(), updatedBy: actor };
      this.#db.prepare('INSERT INTO system_alert_config VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,config_json=excluded.config_json').run(saved.revision, JSON.stringify(saved));
      this.interruptCandidates();
      recordAudit(this.#db, { actor, action: 'system-alert-config', target: 'system', detail: JSON.stringify({ before: previous, after: saved }), result: 'ok' });
      return saved;
    })();
  }

  active(key: string): boolean { return (this.#db.prepare('SELECT active FROM system_alert_state WHERE key=?').get(key) as { active: number } | undefined)?.active === 1; }

  interruptCandidates(observedKeys: Set<string> = new Set()): void {
    const candidates = this.#db.prepare('SELECT key FROM system_alert_state WHERE candidate IS NOT NULL').all() as { key: string }[];
    for (const { key } of candidates) if (!observedKeys.has(key)) this.#db.prepare('UPDATE system_alert_state SET candidate=NULL,candidate_since=NULL WHERE key=?').run(key);
  }

  observe(observation: Observation, config: AlertConfig, now: number): void {
    this.#db.transaction(() => {
      const row = this.#db.prepare('SELECT * FROM system_alert_state WHERE key=?').get(observation.key) as StateRow | undefined;
      if (observation.bad === null) {
        // Unknown interrupts a consecutive-duration candidate; an already active incident remains active.
        if (row) this.#db.prepare('UPDATE system_alert_state SET candidate=NULL,candidate_since=NULL WHERE key=?').run(observation.key);
        return;
      }
      const next = observation.bad ? 1 : 0;
      if (!row) {
        this.#db.prepare('INSERT INTO system_alert_state(key,active,candidate,candidate_since,last_seen) VALUES(?,0,?,?,?)').run(observation.key, next || null, next ? now : null, now);
        return;
      }
      if (next === row.active) {
        this.#db.prepare('UPDATE system_alert_state SET candidate=NULL,candidate_since=NULL,last_seen=? WHERE key=?').run(now, observation.key);
        return;
      }
      if (row.candidate !== next || row.candidate_since === null || now < row.candidate_since) {
        this.#db.prepare('UPDATE system_alert_state SET candidate=?,candidate_since=?,last_seen=? WHERE key=?').run(next, now, now, observation.key);
        return;
      }
      if (now - row.candidate_since < (next ? observation.delayMs : config.recoverySec * 1000)) return;
      const incidentId = next ? randomUUID() : row.incident_id;
      if (!this.#insert({ kind: observation.kind, source: observation.source, phase: next ? 'triggered' : 'recovered', message: observation.message, incidentId }, config, now)) return;
      this.#db.prepare('UPDATE system_alert_state SET active=?,incident_id=?,candidate=NULL,candidate_since=NULL,last_seen=? WHERE key=?').run(next, incidentId, now, observation.key);
    })();
  }

  restartCount(source: string, counter: number, windowMs: number, now: number, containerId = ''): number {
    const row = this.#db.prepare('SELECT container_id,counter,samples_json FROM system_alert_restart WHERE source=?').get(source) as { container_id: string; counter: number; samples_json: string } | undefined;
    let samples: { at: number; count: number }[] = row ? JSON.parse(row.samples_json) as { at: number; count: number }[] : [];
    samples = samples.filter(sample => sample.at <= now && sample.at > now - windowMs);
    if (row && row.container_id === containerId && counter > row.counter) samples.push({ at: now, count: counter - row.counter });
    if (row && (row.container_id !== containerId || counter < row.counter)) samples = []; // New container, counter reset; never treat it as 2^32 restarts.
    this.#db.prepare('INSERT INTO system_alert_restart VALUES(?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET container_id=excluded.container_id,counter=excluded.counter,samples_json=excluded.samples_json,last_seen=excluded.last_seen').run(source, containerId, counter, JSON.stringify(samples.slice(-1000)), now);
    return samples.reduce((sum, sample) => sum + sample.count, 0);
  }

  createTest(actor: string, config: AlertConfig, now: number): AlertEvent {
    const result = this.#db.transaction(() => {
      const event = this.#insert({ kind: 'test', source: 'system', phase: 'test', message: '运维联动测试：仅验证事件记录和已配置的云端上报，不修改现场设备', incidentId: randomUUID() }, config, now);
      if (event) recordAudit(this.#db, { actor, action: 'system-alert-test', target: event.id, result: 'ok' });
      return event;
    })();
    if (!result) throw new AlertError('事件队列已满，未发送事件已保留，请先恢复云连接处理积压', 503);
    return result;
  }

  #insert(data: Pick<AlertEvent, 'kind' | 'source' | 'phase' | 'message' | 'incidentId'>, config: AlertConfig, now: number): AlertEvent | undefined {
    this.prune(config, now);
    let count = (this.#db.prepare('SELECT COUNT(*) n FROM system_alert_event').get() as { n: number }).n;
    if (count >= this.#maxEvents) {
      // Capacity pressure may retire oldest completed/local records; never unsent records.
      this.#db.prepare("DELETE FROM system_alert_event WHERE seq IN (SELECT seq FROM system_alert_event WHERE delivery!='pending' AND (incident_id=? OR incident_id NOT IN (SELECT incident_id FROM system_alert_state WHERE active=1)) ORDER BY seq LIMIT ?)").run(data.phase === 'recovered' ? data.incidentId : '', count - this.#maxEvents + 1);
      count = (this.#db.prepare('SELECT COUNT(*) n FROM system_alert_event').get() as { n: number }).n;
    }
    if (count >= this.#maxEvents) { this.#db.prepare('UPDATE system_alert_health SET queue_full=1 WHERE id=1').run(); return undefined; }
    this.#db.prepare('UPDATE system_alert_health SET queue_full=0 WHERE id=1').run();
    const id = randomUUID(), target = alertTarget(config), delivery = target ? 'pending' : 'local';
    this.#db.prepare('INSERT INTO system_alert_event(id,incident_id,kind,source,phase,message,occurred_at,delivery,target_json) VALUES(?,?,?,?,?,?,?,?,?)').run(id, data.incidentId, data.kind, data.source.slice(0, 128), data.phase, data.message.slice(0, 300), now, delivery, target ? JSON.stringify(target) : null);
    return { id, ...data, occurredAt: new Date(now).toISOString(), delivery, attempts: 0, lastError: '', publishedAt: null };
  }

  events(limit = 100, before?: number): { items: AlertEvent[]; nextCursor: number | null; pending: number; active: number; queueFull: boolean } {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new AlertError('事件分页参数不正确');
    const rows = this.#db.prepare('SELECT * FROM system_alert_event WHERE seq<? ORDER BY seq DESC LIMIT ?').all(before ?? Number.MAX_SAFE_INTEGER, limit) as (EventRow & { seq: number })[];
    return { items: rows.map(mapEvent), nextCursor: rows.length === limit ? rows.at(-1)!.seq : null,
      pending: (this.#db.prepare("SELECT COUNT(*) n FROM system_alert_event WHERE delivery='pending'").get() as { n: number }).n,
      active: (this.#db.prepare('SELECT COUNT(*) n FROM system_alert_state WHERE active=1').get() as { n: number }).n,
      queueFull: (this.#db.prepare('SELECT queue_full FROM system_alert_health WHERE id=1').get() as { queue_full: number }).queue_full === 1 };
  }

  due(now: number): { event: AlertEvent; target: AlertCloudTarget }[] {
    return (this.#db.prepare("SELECT * FROM system_alert_event e WHERE delivery='pending' AND next_attempt<=? AND NOT EXISTS (SELECT 1 FROM system_alert_event prior WHERE prior.incident_id=e.incident_id AND prior.seq<e.seq AND prior.delivery='pending') ORDER BY seq LIMIT 10").all(now) as EventRow[]).map(row => ({ event: mapEvent(row), target: JSON.parse(row.target_json!) as AlertCloudTarget }));
  }
  published(id: string, now: number): void {
    this.#db.prepare("UPDATE system_alert_event SET delivery='published',attempts=attempts+1,last_error='',published_at=? WHERE id=? AND delivery='pending'").run(now, id);
    this.#db.prepare('UPDATE system_alert_health SET queue_full=0 WHERE id=1').run();
  }
  failed(id: string, attempts: number, message: string, now: number): void {
    this.#db.prepare("UPDATE system_alert_event SET attempts=attempts+1,last_error=?,next_attempt=? WHERE id=? AND delivery='pending'").run(message.slice(0, 240), now + Math.min(3600_000, 5000 * 2 ** Math.min(attempts, 10)), id);
  }
  prune(config: AlertConfig, now: number): void {
    const cutoff = now - config.retentionDays * 86400_000;
    this.#db.prepare("DELETE FROM system_alert_event WHERE delivery!='pending' AND occurred_at<? AND incident_id NOT IN (SELECT incident_id FROM system_alert_state WHERE active=1)").run(cutoff);
    this.#db.prepare('DELETE FROM system_alert_state WHERE active=0 AND last_seen<?').run(cutoff);
    this.#db.prepare('DELETE FROM system_alert_restart WHERE last_seen<?').run(cutoff);
  }
}
