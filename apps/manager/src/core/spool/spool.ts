/**
 * 断网缓存与补传（08 号文第 3、6、7 节）。
 *
 * 三件事在这里合流：
 *   · **缓存**：写不出去的批次落进分段日志，等链路恢复
 *   · **补传**：按段顺序重放，整段传完即回收文件
 *   · **写满策略**：丢最旧 / 丢最新 / 停止采集 —— 这是**业务决策**，
 *     不由产品替客户决定（原型早期写死「丢最旧」，是错的）
 *
 * 补传进度落在 spool 目录自己的 `index.db` 里，与主库分开：
 * 缓存目录因此是自描述的，可以整体搬走或单独排查。
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { SegmentLog, SegmentCorruptionError, type RecordRef, type SpoolRecord } from './segment-log.ts';
import { CorruptionState, corruptionMessage, type SpoolCorruption } from './corruption-state.ts';

/** 写满时的处置方式。没有「默认正确」的选项，必须显式配置 */
export type FullPolicy = 'drop-oldest' | 'drop-newest' | 'stop-accepting';

export type EnqueueResult = 'stored' | 'dropped-oldest' | 'dropped-newest' | 'rejected';

export interface SpoolOptions {
  dir: string;
  /** 缓存上限（字节），默认 2 GB */
  maxBytes?: number;
  /** 写满策略，默认丢最旧 —— 但部署时必须显式确认，见类注释 */
  fullPolicy?: FullPolicy;
  maxSegmentBytes?: number;
  flushIntervalMs?: number;
  /**
   * 写满告警。**只在进入/离开写满状态时各触发一次**，
   * 不是每条都告警 —— 断网时每秒上千条，逐条告警等于把告警系统打死。
   */
  onFull?: (info: { policy: FullPolicy; bytes: number; maxBytes: number; full: boolean }) => void;
  /**
   * 落盘失败告警。
   *
   * 与 `onFull` 是**两件不同的事**，早先只有前者，于是出现了一个很难看的不对称：
   * 「逻辑写满」（超过 maxBytes）会告警加审计，而「物理写不进去」
   * （ENOSPC、磁盘故障、权限）反而悄无声息 —— 后者明明更严重。
   *
   * `phase` 区分是写记录时失败还是 fsync 时失败：前者这条数据没进去，
   * 后者数据在页缓存里但没落盘，掉电就没了。两种都要报，处置方式不同。
   */
  onWriteError?: (info: { phase: 'append' | 'flush'; error: string }) => void;
  /** 注入 fsync，仅测试用；转交 SegmentLog，理由见那边的说明 */
  fsyncFn?: (handle: import('node:fs/promises').FileHandle) => Promise<void>;
}

export interface SpoolMetrics {
  /** 待补传条数（估算：按段内记录数累计） */
  pending: number;
  bytes: number;
  maxBytes: number;
  usagePercent: number;
  full: boolean;
  policy: FullPolicy;
  segments: number;
  droppedOldest: number;
  droppedNewest: number;
  rejected: number;
  replayed: number;
  /** 最近一次刷盘失败原因；空串表示落盘正常 */
  lastFlushError: string;
  /** 最近一次追加失败；只有后续追加成功才清除，不代表 fsync 已恢复。 */
  lastAppendError: string;
  /** Read/reclamation errors during replay; cleared only by a subsequent successful storage traversal. */
  lastReplayError: string;
  /** Earliest known damaged record, retained across restart until verified repair. */
  corruption?: SpoolCorruption | null;
  /** No healthy claim until this open lifecycle has completed both append and fsync. */
  writeHealth: 'unknown' | 'healthy' | 'failed';
}

export class SpoolCapacityError extends Error {
  constructor() {
    super('缓存容量不能小于当前占用；请等待补传释放空间后重试');
    this.name = 'SpoolCapacityError';
  }
}

export class Spool {
  readonly dir: string;
  #maxBytes: number;
  #policy: FullPolicy;
  // Capacity checks, writes, and policy commits share one queue. Otherwise an enqueue
  // already awaiting filesystem IO could pass an obsolete capacity check during a save.
  #writes: Promise<unknown> = Promise.resolve();
  #closed = false;

  #log: SegmentLog;
  #db: Database.Database;
  #o: SpoolOptions;
  #full = false;
  #lastAppendError = '';
  #lastReplayError = '';
  #hasSuccessfulAppend = false;
  #corruption: CorruptionState;
  #stats = { pending: 0, droppedOldest: 0, droppedNewest: 0, rejected: 0, replayed: 0 };

  private constructor(opts: SpoolOptions, log: SegmentLog, db: Database.Database) {
    this.dir = opts.dir;
    this.#maxBytes = opts.maxBytes ?? 2 * 1024 * 1024 * 1024;
    this.#policy = opts.fullPolicy ?? 'drop-oldest';
    this.#o = opts;
    this.#log = log;
    this.#db = db;
    this.#corruption = new CorruptionState(db);
    this.#rememberLogCorruptions();
  }

  get maxBytes(): number { return this.#maxBytes; }
  get policy(): FullPolicy { return this.#policy; }
  /** Recovered durable queue count, available before any filesystem capacity scan. */
  get pendingCount(): number { return this.#stats.pending; }
  /** Includes persistent integrity faults even when a capacity scan cannot run. */
  get storageError(): string {
    const corruption = this.#corruption.current;
    return corruption ? corruptionMessage(corruption)
      : this.#lastReplayError || this.#lastAppendError || this.#log.lastFlushError || '';
  }

  /** Available even when capacity scanning fails; no filesystem IO or state changes. */
  get writeHealth(): SpoolMetrics['writeHealth'] {
    if (this.#corruption.current || this.#lastAppendError || this.#lastReplayError || this.#log.lastFlushError) return 'failed';
    return this.#hasSuccessfulAppend && this.#log.hasSuccessfulFlush ? 'healthy' : 'unknown';
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error('缓存已关闭'));
    const next = this.#writes.then(operation);
    this.#writes = next.catch(() => undefined);
    return next;
  }

  /**
   * Reconfigure without dropping records. The synchronous commit callback lets the
   * application persist configuration and audit before publishing the new policy.
   * If persistence fails, the old runtime policy remains in force.
   */
  configure(options: { maxBytes: number; fullPolicy: FullPolicy }, commit: () => void = () => {}): Promise<void> {
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0
      || !['drop-oldest', 'drop-newest', 'stop-accepting'].includes(options.fullPolicy)) {
      return Promise.reject(new Error('缓存策略无效'));
    }
    return this.#serialize(async () => {
      const bytes = await this.#log.totalBytes();
      if (options.maxBytes < this.maxBytes && options.maxBytes < bytes) throw new SpoolCapacityError();
      commit();
      this.#maxBytes = options.maxBytes;
      this.#policy = options.fullPolicy;
      // Full-state events are emitted by the next write, never by the settings transaction.
    });
  }

  static async open(opts: SpoolOptions): Promise<Spool> {
    mkdirSync(opts.dir, { recursive: true });
    const log = await SegmentLog.open({
      dir: opts.dir,
      ...(opts.maxSegmentBytes === undefined ? {} : { maxSegmentBytes: opts.maxSegmentBytes }),
      ...(opts.flushIntervalMs === undefined ? {} : { flushIntervalMs: opts.flushIntervalMs }),
      // 定时刷盘没有调用方能 catch，必须由这里转成告警
      onFlushError: (e) => opts.onWriteError?.({ phase: 'flush', error: e.message }),
      ...(opts.fsyncFn === undefined ? {} : { fsyncFn: opts.fsyncFn }),
    });
    const db = new Database(join(opts.dir, 'index.db'));
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS progress (
      id INTEGER PRIMARY KEY CHECK (id = 1), segment INTEGER NOT NULL, offset INTEGER NOT NULL)`);
    db.exec(`CREATE TABLE IF NOT EXISTS counters (
      name TEXT PRIMARY KEY, value INTEGER NOT NULL)`);

    const spool = new Spool(opts, log, db);
    spool.#stats.pending = spool.#countPending();
    return spool;
  }

  /** 下一条待补传记录的位置；没有进度时从最旧的段开头开始 */
  #progress(): RecordRef | undefined {
    const row = this.#db.prepare('SELECT segment, offset FROM progress WHERE id = 1').get() as
      { segment: number; offset: number } | undefined;
    return row ? { segment: row.segment, offset: row.offset } : undefined;
  }

  #setProgress(ref: RecordRef): void {
    this.#db.prepare(
      `INSERT INTO progress (id, segment, offset) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET segment = excluded.segment, offset = excluded.offset`,
    ).run(ref.segment, ref.offset);
  }

  #countPending(): number {
    const row = this.#db.prepare("SELECT value FROM counters WHERE name = 'pending'").get() as
      { value: number } | undefined;
    return row?.value ?? 0;
  }

  #bumpPending(delta: number): void {
    const next = Math.max(0, this.#stats.pending + delta);
    this.#persistPending(next);
    this.#stats.pending = next;
  }

  #persistPending(next: number): void {
    this.#db.prepare(
      `INSERT INTO counters (name, value) VALUES ('pending', ?)
       ON CONFLICT(name) DO UPDATE SET value = excluded.value`,
    ).run(next);
  }

  #signalFull(full: boolean, bytes: number): void {
    if (full === this.#full) return;                 // 只在状态翻转时告警
    this.#full = full;
    this.#o.onFull?.({ policy: this.policy, bytes, maxBytes: this.maxBytes, full });
  }

  /**
   * 入队一条待发数据。
   *
   * 写满时按配置的策略处置，并**产生一次告警**。返回值告诉调用方到底发生了什么 ——
   * 静默丢弃是这套机制里最不能接受的行为。
   */
  async enqueue(payload: unknown): Promise<EnqueueResult> {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    return this.#serialize(() => this.#enqueue(body));
  }

  async #enqueue(body: Buffer): Promise<EnqueueResult> {
    try { return await this.#appendWithCapacity(body); }
    catch (e) {
      if (e instanceof SegmentCorruptionError) this.#corruption.record(e);
      this.#rememberLogCorruptions();
      // Capacity IO, segment rotation, append and index updates are all part of
      // accepting a durable record. An early IO failure must stay observable too.
      const code = e && typeof e === 'object' && 'code' in e ? e.code : undefined;
      const knownCode = typeof code === 'string'
        && ['ENOSPC', 'EIO', 'EROFS', 'EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EMFILE', 'ENFILE', 'EBADF', 'EDQUOT'].includes(code)
        ? code : 'IO_ERROR';
      this.#lastAppendError = this.#corruption.current
        ? corruptionMessage(this.#corruption.current!) : `缓存写入失败（${knownCode}）`;
      this.#o.onWriteError?.({ phase: 'append', error: (e as Error).message });
      throw e;
    }
  }

  async #appendWithCapacity(body: Buffer): Promise<EnqueueResult> {
    let bytes = await this.#log.totalBytes();

    if (bytes + body.length > this.maxBytes) {
      this.#signalFull(true, bytes);
      // A capacity policy is not permission to discard unverified damaged data.
      if (this.#corruption.current) {
        this.#stats.rejected += 1;
        return 'rejected';
      }
      if (this.policy === 'drop-newest') {
        this.#stats.droppedNewest += 1;
        return 'dropped-newest';
      }
      if (this.policy === 'stop-accepting') {
        this.#stats.rejected += 1;
        return 'rejected';
      }
      /*
       * drop-oldest：**循环**回收最旧的整段直到腾出空间。
       * 只丢一段是不够的 —— 一段的大小与所需空间没有任何关系，实测会超限。
       *
       * 当前写入段不能删，因此占用的真实上限是 `maxBytes + 一个段大小`。
       * 这是分段结构的固有代价：要更紧的上限就得把段调小，代价是段文件数量变多。
       */
      for (;;) {
        const oldest = this.#log.segments.find((s) => s !== this.#log.currentSegment);
        if (oldest === undefined) break;
        await this.#dropSegment(oldest);
        bytes = await this.#log.totalBytes();
        if (bytes + body.length <= this.maxBytes) break;
      }
    } else if (bytes + body.length <= this.maxBytes * 0.9) {
      this.#signalFull(false, bytes);
    }

    await this.#log.append(body);
    this.#bumpPending(1);
    this.#lastAppendError = '';
    this.#hasSuccessfulAppend = true;
    return 'stored';
  }

  /** 丢掉一整段。若补传进度还指向它，进度要跟着前移，否则会读到已删的段 */
  async #dropSegment(id: number): Promise<void> {
    if (this.#corruption.current) throw this.#protectedError();
    let dropped = 0;
    const progress = this.#progress();
    // Already acknowledged records occupy disk until the whole segment is reclaimed,
    // but must not be subtracted from the pending counter a second time.
    if (!progress || progress.segment <= id) {
      for await (const r of this.#log.read({ segment: id, offset: progress?.segment === id ? progress.offset : 0 })) {
        if (r.segment !== id) break;
        this.#decode(r);
        dropped += 1;
      }
    }
    await this.#log.removeSegment(id);
    this.#stats.droppedOldest += dropped;
    this.#bumpPending(-dropped);
    const p = this.#progress();
    if (!p || p.segment <= id) {
      const next = this.#log.segments.find((s) => s > id);
      if (next !== undefined) this.#setProgress({ segment: next, offset: 0 });
    }
  }

  /** Retry previously failed cleanup even when no new data arrives after recovery. */
  async #reclaimAcknowledged(): Promise<void> {
    const progress = this.#progress();
    if (!progress) return;
    const corruption = this.#corruption.current;
    if (corruption && this.#past(progress, corruption)) throw this.#protectedError();
    for (const id of this.#log.segments) {
      if (id >= progress.segment) break;
      await this.#log.removeSegment(id);
    }
  }

  #past(ref: RecordRef, boundary: RecordRef): boolean {
    return ref.segment > boundary.segment || ref.segment === boundary.segment && ref.offset > boundary.offset;
  }

  #protectedError(): SegmentCorruptionError {
    const c = this.#corruption.current!;
    return new SegmentCorruptionError(c.segment, c.offset, c.reason, c.segmentBytes);
  }

  #rememberLogCorruptions(): void {
    for (const info of this.#log.corruptions) this.#corruption.record(info);
  }

  #decode(record: SpoolRecord): unknown {
    try { return JSON.parse(record.payload.toString('utf8')); }
    catch { throw new SegmentCorruptionError(record.segment, record.offset, 'invalid-json', record.segmentBytes); }
  }

  /** Validate the entire original segment before lifting a durable protection. */
  async #verifyRepair(): Promise<void> {
    const known = this.#corruption.current;
    if (!known) return;
    let bytes: number;
    try { bytes = await this.#log.verifySegment(known.segment, record => { this.#decode(record); }); }
    catch (e) {
      if (!(e instanceof SegmentCorruptionError)) throw e;
      this.#corruption.record(e);
      // Valid records before the damage may still be delivered. Never rewind ACKs.
      const progress = this.#progress();
      if (progress && this.#past(progress, this.#corruption.current!)) throw this.#protectedError();
      return;
    }
    // A valid shorter prefix is deletion, not proof that the missing data recovered.
    if (bytes < known.segmentBytes || bytes <= known.offset) throw this.#protectedError();
    this.#corruption.clear(known.segment);
    this.#lastReplayError = '';
    if (this.#lastAppendError.startsWith('缓存损坏：')) this.#lastAppendError = '';
    // Other known damaged segments retain their own length/offset evidence.
    if (this.#corruption.current) await this.#verifyRepair();
  }

  /**
   * 补传。
   *
   * 逐条发送并在**每条成功后**推进进度 —— 中途断掉时不会重发已确认的部分，
   * 也不会漏掉未确认的。整段传完即回收文件。
   *
   * `ratePerSec` 用于给补传限速：补传若全速发送会与实时数据争带宽（08 号文第 6 节）。
   */
  async replay(
    send: (payload: unknown) => Promise<void>,
    opts: { ratePerSec?: number; maxRecords?: number } = {},
  ): Promise<{ sent: number; failed: number }> {
    const gap = opts.ratePerSec && opts.ratePerSec > 0 ? 1000 / opts.ratePerSec : 0;
    let sent = 0;
    let failed = 0;
    try {
      await this.#serialize(async () => { await this.#verifyRepair(); await this.#reclaimAcknowledged(); });
      for await (const rec of this.#log.read(this.#progress())) {
        if (opts.maxRecords !== undefined && sent >= opts.maxRecords) break;
        const protectedAt = this.#corruption.current;
        if (protectedAt && this.#past({ segment: rec.segment, offset: rec.nextOffset }, protectedAt)) {
          throw this.#protectedError();
        }
        const payload = this.#decode(rec);
        try {
          await send(payload);
        } catch {
          failed += 1;
          break;                                     // 链路又断了，保住进度等下次
        }
        sent += 1;
        await this.#serialize(async () => {
          const corruption = this.#corruption.current;
          if (corruption && this.#past({ segment: rec.segment, offset: rec.nextOffset }, corruption)) throw this.#protectedError();
          const progress = this.#progress();
          // Enqueue may have intentionally reclaimed a full segment while cloud IO
          // was in flight. Never move that progress backwards or decrement twice.
          if (!progress || rec.segment > progress.segment
            || rec.segment === progress.segment && rec.nextOffset > progress.offset) {
            const pending = Math.max(0, this.#stats.pending - 1);
            this.#db.transaction(() => {
              this.#setProgress({ segment: rec.segment, offset: rec.nextOffset });
              this.#persistPending(pending);
            })();
            this.#stats.pending = pending;
          }
          this.#stats.replayed += 1;
          await this.#reclaimAcknowledged();
        });
        if (gap > 0) await new Promise((r) => setTimeout(r, gap));
      }
      this.#lastReplayError = '';
    } catch (e) {
      if (e instanceof SegmentCorruptionError) this.#corruption.record(e);
      this.#rememberLogCorruptions();
      const code = e && typeof e === 'object' && 'code' in e ? e.code : undefined;
      const knownCode = typeof code === 'string'
        && ['EIO', 'EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EMFILE', 'ENFILE', 'EBADF', 'EROFS'].includes(code)
        ? code : 'IO_ERROR';
      this.#lastReplayError = this.#corruption.current ? corruptionMessage(this.#corruption.current!)
        : `缓存补传存储访问失败（${knownCode}）`;
      failed += 1;
    }
    return { sent, failed };
  }

  async metrics(): Promise<SpoolMetrics> {
    const bytes = await this.#log.totalBytes();
    return {
      pending: this.#stats.pending,
      bytes,
      maxBytes: this.maxBytes,
      usagePercent: this.maxBytes === 0 ? 0 : Math.round((bytes / this.maxBytes) * 1000) / 10,
      full: this.#full,
      policy: this.policy,
      segments: this.#log.segments.length,
      droppedOldest: this.#stats.droppedOldest,
      droppedNewest: this.#stats.droppedNewest,
      rejected: this.#stats.rejected,
      /** 最近一次刷盘失败原因，空表示落盘正常。诊断包与控制台据此判断磁盘健康 */
      lastFlushError: this.#log.lastFlushError ?? '',
      lastAppendError: this.#lastAppendError,
      lastReplayError: this.#corruption.current ? corruptionMessage(this.#corruption.current!) : this.#lastReplayError,
      corruption: this.#corruption.current,
      writeHealth: this.writeHealth,
      replayed: this.#stats.replayed,
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#writes;
    await this.#log.close();
    this.#db.close();
  }
}
