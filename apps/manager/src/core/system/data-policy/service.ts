import type { Db } from '../../db.ts';
import type { ValueHistory } from '../../edge/history.ts';
import type { SpoolDrainer } from '../../spool/drainer.ts';
import { SpoolCapacityError, type Spool } from '../../spool/spool.ts';
import { DataPolicyRepo } from './repo.ts';
import { DataPolicyError, parseDataPolicy, type DataPolicyConfig, type DataPolicySnapshot } from './types.ts';

interface Options { db: Db; history: ValueHistory; spool: Spool; drainer: SpoolDrainer }

/** Coordinates a single running collector/spool with durable revisioned settings. */
export class DataPolicyService {
  #o: Options;
  #repo: DataPolicyRepo;
  constructor(options: Options) {
    this.#o = options;
    this.#repo = new DataPolicyRepo(options.db);
  }

  #runtime(): DataPolicyConfig {
    const { history, spool, drainer } = this.#o;
    return { historyMaxRows: history.limits.maxRows, historyMinGapSec: history.limits.minGapSec,
      spoolMaxBytes: spool.maxBytes, spoolFullPolicy: spool.policy, replayRatePerSec: drainer.ratePerSec };
  }

  async get(): Promise<DataPolicySnapshot> {
    const metrics = await this.#o.spool.metrics();
    const saved = this.#repo.read();
    const runtime = this.#runtime();
    return {
      revision: saved?.revision ?? 0, config: saved?.config ?? runtime,
      configSource: saved ? 'saved' : 'deployment',
      effective: { ...runtime, replayRunning: this.#o.drainer.running },
      usage: { historyRows: this.#o.history.rows, spoolBytes: metrics.bytes,
        spoolPending: metrics.pending, spoolUsagePercent: metrics.usagePercent },
      apply: { history: 'immediate', spool: 'next-enqueue', replay: 'next-round' },
      logs: { configurable: false, maxFileBytes: 10 * 1024 * 1024, maxFiles: 3 },
      updatedAt: saved?.updatedAt ?? '', updatedBy: saved?.updatedBy ?? '',
    };
  }

  async save(input: unknown, actor: string): Promise<DataPolicySnapshot> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new DataPolicyError('数据策略请求无效');
    const b = input as Record<string, unknown>;
    if (Object.keys(b).some((k) => !['expectedRevision', 'config', 'confirmLoss'].includes(k))) {
      throw new DataPolicyError('包含不支持的保存字段');
    }
    const revision = b['expectedRevision'];
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
      throw new DataPolicyError('缺少有效的配置修订号，请刷新后重试');
    }
    if (b['confirmLoss'] !== undefined && typeof b['confirmLoss'] !== 'boolean') {
      throw new DataPolicyError('请明确确认缓存写满后的数据取舍');
    }
    const config = parseDataPolicy(b['config']);
    try {
      await this.#o.spool.configure({ maxBytes: config.spoolMaxBytes, fullPolicy: config.spoolFullPolicy }, () => {
        // No awaits between revision/capacity checks, the durable transaction, and
        // runtime publication: collection cannot interleave with these steps.
        const current = this.#repo.read();
        if ((current?.revision ?? 0) !== revision) {
          throw new DataPolicyError('数据策略已被其他管理员修改，请刷新后重新确认', 'revision_conflict', 409);
        }
        const before = this.#runtime();
        if (config.historyMaxRows !== before.historyMaxRows && config.historyMaxRows > 0
          && config.historyMaxRows < this.#o.history.rows) {
          throw new DataPolicyError('历史条数上限不能小于当前占用；关闭记录可设为 0，既有历史会保留', 'capacity_in_use', 409);
        }
        if (config.spoolFullPolicy !== before.spoolFullPolicy && config.spoolFullPolicy !== 'stop-accepting'
          && b['confirmLoss'] !== true) {
          throw new DataPolicyError('切换后缓存写满时会丢弃数据，请确认后保存；当前缓存不会被清理', 'loss_confirmation_required', 409);
        }
        this.#repo.save(config, revision, actor, before);
        this.#o.history.configure({ maxRows: config.historyMaxRows, minGapSec: config.historyMinGapSec });
        this.#o.drainer.configure(config.replayRatePerSec);
      });
    } catch (e) {
      if (e instanceof SpoolCapacityError) throw new DataPolicyError(e.message, 'capacity_in_use', 409);
      throw e;
    }
    return this.get();
  }
}
