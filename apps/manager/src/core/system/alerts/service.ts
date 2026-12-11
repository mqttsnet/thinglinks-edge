import type { Db } from '../../db.ts';
import { AlertError, type AlertConfig, type AlertsDependencies } from './types.ts';
import { validateAlertConfig } from './config.ts';
import { AlertsRepository, alertTarget } from './repository.ts';
import { observations } from './observations.ts';

export class AlertsService {
  #repo: AlertsRepository;
  #deps: AlertsDependencies;
  #timer: NodeJS.Timeout | undefined;
  #sampling: Promise<void> | undefined;
  #draining: Promise<void> | undefined;
  #closed = false;
  #lastSampleAt: string | null = null;
  #samplingError = '';
  constructor(db: Db, deps: AlertsDependencies) {
    this.#deps = deps; this.#repo = new AlertsRepository(db, deps.maxEvents);
    // During a Manager outage measurements are unknown. Preserve active incidents, restart unconfirmed timers.
    this.#repo.interruptCandidates();
  }
  #now(): number { return this.#deps.now?.() ?? Date.now(); }
  config(): AlertConfig { return this.#repo.config(); }
  async save(input: unknown, actor: string): Promise<AlertConfig> {
    const previous = this.config(), next = validateAlertConfig(input, previous);
    if (next.cloud.enabled && (!previous.cloud.enabled || !previous.destination || JSON.stringify(next.cloud) !== JSON.stringify(previous.cloud))) {
      if (!this.#deps.cloud) throw new AlertError('当前部署未提供云端运维联动', 503);
      try { next.destination = await this.#deps.cloud.validate(next.cloud); }
      catch (error) { throw new AlertError(error instanceof AlertError ? error.message : '无法校验当前网关物模型，请确认云连接和绑定版本后重试', 422); }
    }
    return this.#repo.save(next, previous.revision, actor, this.#now());
  }
  events(limit = 100, before?: number) { return { ...this.#repo.events(limit, before), lastSampleAt: this.#lastSampleAt, samplingError: this.#samplingError }; }
  createTest(actor: string) { return this.#repo.createTest(actor, this.config(), this.#now()); }
  start(): void {
    if (this.#timer) return;
    this.#closed = false;
    this.#timer = setInterval(() => { void this.tick(); }, Math.max(5000, this.#deps.intervalMs ?? 15_000));
    this.#timer.unref();
    void this.tick();
  }
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await Promise.all([this.#sampling, this.#draining]);
  }
  tick(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#sampling ??= this.#sample().catch(() => { this.#samplingError = '告警处理未完成，请检查存储和运行状态'; }).finally(() => { this.#sampling = undefined; });
    return this.#sampling.then(() => {
      if (this.#closed) return;
      this.#draining ??= this.#drain().catch(() => { this.#samplingError = '告警上报队列处理失败，待发送事件已保留'; }).finally(() => { this.#draining = undefined; });
      return this.#draining;
    });
  }
  async #sample(): Promise<void> {
    const config = this.config(), now = this.#now();
    if (config.enabled) {
      try {
        const sample = await this.#deps.sample();
        // A settings edit while an asynchronous sample was in flight must take effect on the next complete sample.
        if (this.config().revision === config.revision) {
          const readings = observations(sample, config, this.#repo, now);
          this.#repo.interruptCandidates(new Set(readings.map(reading => reading.key)));
          for (const observation of readings) this.#repo.observe(observation, config, now);
        }
        this.#lastSampleAt = new Date(now).toISOString();
        this.#samplingError = Object.values(sample).some(value => value === null) ? '部分检测项暂不可用，相关告警保持原状态' : '';
      } catch { this.#repo.interruptCandidates(); this.#samplingError = '部分运行状态暂时无法读取，已有告警保持原状态'; }
    }
    this.#repo.prune(config, now);
  }
  async #drain(): Promise<void> {
    const now = this.#now();
    for (const { event, target } of this.#repo.due(now)) {
      if (this.#closed) return;
      const current = this.config();
      if (!this.#deps.cloud || !current.cloud.enabled) {
        this.#repo.failed(event.id, event.attempts, '云端联动未启用，事件保留待发送', now); continue;
      }
      if (JSON.stringify(target) !== JSON.stringify(alertTarget(current))) {
        this.#repo.failed(event.id, event.attempts, '云端目标配置已变更，原事件暂停上报；恢复原映射后重试', now); continue;
      }
      try {
        await this.#deps.cloud.publish(event, target);
        this.#repo.published(event.id, this.#now());
      } catch (error) {
        // Never persist arbitrary broker errors: they may contain connection credentials or payloads.
        this.#repo.failed(event.id, event.attempts, error instanceof AlertError ? error.message : '云端上报未完成，稍后重试；未确认云端入库或通知送达', this.#now());
      }
    }
  }
}
