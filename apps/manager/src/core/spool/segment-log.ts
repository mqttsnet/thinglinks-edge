/**
 * append-only 分段日志 —— 断网缓存的载体（08 号文第 3 节）。
 *
 * 为什么不用 SQLite：缓存的访问模式是**纯顺序写 + 纯顺序读 + 整段删除**，
 * 用不到 SQL 的任何能力；而 SQLite 单写者 + 每事务 fsync 在高频写入下放大严重。
 * 断网 1 小时按 1.4k 点/秒估算约 500 万条，存得下但写入吞吐与磁盘寿命都是问题。
 *
 * 记录格式（8 字节头 + 载荷）：
 *
 *     [u32 载荷长度][u32 载荷 CRC32][载荷]
 *
 * 长度与校验都要：只有长度时，尾部残缺记录可能恰好长度合法而内容是垃圾；
 * 只有校验时，无法知道该读多少字节。
 */
import { open, readdir, mkdir, unlink, stat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { constants as bufferConstants } from 'node:buffer';

const HEADER = 8;
const SEG_EXT = '.seg';
const CRC_CHUNK_BYTES = 64 * 1024;
/**
 * 刷盘连续失败时的退避上限。
 *
 * 磁盘真坏了会一直失败，按正常间隔重试等于每 200ms 刷一条告警日志 ——
 * 噪音会把真正有用的信息淹掉。退避到 30 秒既保住「恢复后能自愈」，
 * 又不至于刷屏。
 */
const MAX_FLUSH_BACKOFF_MS = 30_000;
/** 段文件名固定 8 位十进制，保证字典序等于数值序 */
const segName = (id: number) => String(id).padStart(8, '0') + SEG_EXT;

export interface SegmentLogOptions {
  dir: string;
  /** 单段上限，默认 64 MB */
  maxSegmentBytes?: number;
  /**
   * 刷盘间隔（毫秒），默认 200。
   * 每条都 fsync 会毁掉吞吐与磁盘寿命；掉电最多丢这段时间的数据，
   * 对边缘采集是可接受的取舍 —— 但必须是**明示**的取舍，不能默默不刷。
   */
  flushIntervalMs?: number;
  /**
   * 刷盘失败回调。
   *
   * **必须有人接住。** 定时刷盘是 fire-and-forget 的，fsync 失败没有调用方能
   * catch；早先这里写的是 `.catch(() => undefined)`，于是磁盘故障时刷盘静默失败，
   * 而 spool 照常报告「数据已存」—— 那是最坏的一种谎报：
   * 界面一切正常，数据其实没落盘。
   */
  onFlushError?: (e: Error) => void;
  /**
   * 注入 fsync 实现，**仅测试用**。
   *
   * 需要它是因为「刷盘失败」在真实文件系统上很难确定性复现：
   * 删目录、改权限都挡不住已打开的 fd（POSIX 语义，inode 活到 fd 关闭）。
   * 没有这个注入口，相关测试只能靠时序碰运气 —— 那种测试比没有更糟。
   * 与 MicroBatcher 的 setTimer / CloudGateway 的 connectFn 是同一类做法。
   */
  fsyncFn?: (handle: FileHandle) => Promise<void>;
  /** Isolated IO-fault tests; production uses fs.stat. */
  statFn?: (path: string) => Promise<{ size: number }>;
  /** Isolated read/reclamation IO-fault tests; production uses fs.open/fs.unlink. */
  readOpenFn?: (path: string) => Promise<FileHandle>;
  unlinkFn?: (path: string) => Promise<void>;
  /** Isolated partial-write and append/read race tests. */
  writeFn?: (handle: FileHandle, buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesWritten: number }>;
}

export interface RecordRef {
  segment: number;
  /** 记录**头部**在段内的字节偏移 */
  offset: number;
}

export interface SpoolRecord extends RecordRef {
  payload: Buffer;
  /** Immutable read snapshot size, used to detect destructive "repairs". */
  segmentBytes: number;
  /** 该记录之后的偏移，用于记录消费进度 */
  nextOffset: number;
}

export class SegmentLogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SegmentLogError';
  }
}

export type SegmentCorruptionReason = 'crc-mismatch' | 'invalid-length' | 'truncated-header'
  | 'truncated-payload' | 'unexpected-eof' | 'invalid-json';

export interface SegmentCorruptionInfo extends RecordRef {
  reason: SegmentCorruptionReason;
  segmentBytes: number;
}

/** Stable, payload-free fault details for persistence, alarms, and controlled recovery. */
export class SegmentCorruptionError extends SegmentLogError implements SegmentCorruptionInfo {
  readonly code = 'SPOOL_CORRUPT';
  readonly segment: number;
  readonly offset: number;
  readonly reason: SegmentCorruptionReason;
  readonly segmentBytes: number;

  constructor(segment: number, offset: number, reason: SegmentCorruptionReason, segmentBytes: number) {
    super(`缓存分段 ${segment} 在偏移 ${offset} 处损坏（${reason}），已保留原始文件`);
    this.name = 'SegmentCorruptionError';
    this.segment = segment;
    this.offset = offset;
    this.reason = reason;
    this.segmentBytes = segmentBytes;
  }
}

interface ReadSnapshot {
  segments: number[];
  currentId: number;
  currentBytes: number;
}

export class SegmentLog {
  readonly dir: string;
  readonly maxSegmentBytes: number;
  readonly flushIntervalMs: number;

  #handle: FileHandle | undefined;
  #currentId = 0;
  #currentBytes = 0;
  #segments: number[] = [];
  #chain: Promise<unknown> = Promise.resolve();
  #dirty = false;
  #flushTimer: NodeJS.Timeout | undefined;
  #lastFlushError: string | undefined;
  #hasSuccessfulFlush = false;
  readonly #onFlushError: ((e: Error) => void) | undefined;
  readonly #fsync: (h: FileHandle) => Promise<void>;
  readonly #stat: (path: string) => Promise<{ size: number }>;
  readonly #readOpen: (path: string) => Promise<FileHandle>;
  readonly #unlink: (path: string) => Promise<void>;
  readonly #write: NonNullable<SegmentLogOptions['writeFn']>;
  /** 连续刷盘失败时的退避间隔；成功一次即归零。0 表示用正常间隔 */
  #flushBackoff = 0;
  #closed = false;
  readonly #corruptions = new Map<number, SegmentCorruptionInfo>();
  #appendNeedsRoll = false;

  private constructor(opts: SegmentLogOptions) {
    this.dir = opts.dir;
    this.maxSegmentBytes = opts.maxSegmentBytes ?? 64 * 1024 * 1024;
    this.flushIntervalMs = opts.flushIntervalMs ?? 200;
    this.#onFlushError = opts.onFlushError;
    this.#fsync = opts.fsyncFn ?? ((h) => h.sync());
    this.#stat = opts.statFn ?? stat;
    this.#readOpen = opts.readOpenFn ?? ((path) => open(path, 'r'));
    this.#unlink = opts.unlinkFn ?? unlink;
    this.#write = opts.writeFn ?? ((handle, buffer, offset, length, position) => handle.write(buffer, offset, length, position));
  }

  static async open(opts: SegmentLogOptions): Promise<SegmentLog> {
    const log = new SegmentLog(opts);
    await mkdir(log.dir, { recursive: true });
    const files = await readdir(log.dir);
    log.#segments = files
      .filter((f) => f.endsWith(SEG_EXT))
      .map((f) => Number(f.slice(0, -SEG_EXT.length)))
      .filter((n) => Number.isInteger(n))
      .sort((a, b) => a - b);

    if (log.#segments.length === 0) {
      log.#currentId = 1;
      log.#segments = [1];
      log.#currentBytes = 0;
    } else {
      log.#currentId = log.#segments[log.#segments.length - 1]!;
      // Never guess that a damaged suffix was only an interrupted write. Keep every
      // byte as evidence and append to a clean segment until maintenance repairs it.
      try {
        log.#currentBytes = await log.#verifyFile(log.#currentId);
      } catch (e) {
        if (!(e instanceof SegmentCorruptionError)) throw e;
        log.#currentId += 1;
        log.#segments.push(log.#currentId);
      }
    }
    log.#handle = await open(log.#path(log.#currentId), 'a+');
    return log;
  }

  #path(id: number): string { return join(this.dir, segName(id)); }

  #fault(segment: number, offset: number, reason: SegmentCorruptionReason, segmentBytes: number): SegmentCorruptionError {
    const error = new SegmentCorruptionError(segment, offset, reason, segmentBytes);
    if (segment === this.#currentId && this.#handle) this.#appendNeedsRoll = true;
    const previous = this.#corruptions.get(segment);
    this.#corruptions.set(segment, {
      segment,
      offset: previous && previous.offset < offset ? previous.offset : offset,
      reason: previous && previous.offset < offset ? previous.reason : reason,
      segmentBytes: Math.max(previous?.segmentBytes ?? 0, segmentBytes),
    });
    return error;
  }

  /** Short reads are legal; only zero bytes before the fixed snapshot ends is EOF. */
  async #readFully(fh: FileHandle, buffer: Buffer, position: number, id: number, recordOffset: number, size: number): Promise<void> {
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await fh.read(buffer, read, buffer.length - read, position + read);
      if (bytesRead === 0) throw this.#fault(id, recordOffset, 'unexpected-eof', size);
      read += bytesRead;
    }
  }

  async *#readRecords(fh: FileHandle, id: number, size: number, from = 0): AsyncGenerator<SpoolRecord> {
    if (!Number.isSafeInteger(from) || from < 0 || from > size) throw this.#fault(id, from, 'invalid-length', size);
    let off = from;
    const head = Buffer.alloc(HEADER);
    while (off < size) {
      if (size - off < HEADER) throw this.#fault(id, off, 'truncated-header', size);
      await this.#readFully(fh, head, off, id, off, size);
      const len = head.readUInt32BE(0);
      const expect = head.readUInt32BE(4);
      if (len > bufferConstants.MAX_LENGTH) throw this.#fault(id, off, 'invalid-length', size);
      if (len > size - off - HEADER) throw this.#fault(id, off, 'truncated-payload', size);
      // A corrupt length can fit a sparse file. Check its CRC with bounded memory
      // before allocating a large body; valid historical oversized records still work.
      if (len > CRC_CHUNK_BYTES) {
        let actual = 0;
        const chunk = Buffer.alloc(CRC_CHUNK_BYTES);
        for (let position = 0; position < len; position += chunk.length) {
          const part = chunk.subarray(0, Math.min(chunk.length, len - position));
          await this.#readFully(fh, part, off + HEADER + position, id, off, size);
          actual = crc32(part, actual);
        }
        if (actual !== expect) throw this.#fault(id, off, 'crc-mismatch', size);
      }
      const body = Buffer.alloc(len);
      await this.#readFully(fh, body, off + HEADER, id, off, size);
      if (crc32(body) !== expect) throw this.#fault(id, off, 'crc-mismatch', size);
      yield { segment: id, offset: off, payload: body, nextOffset: off + HEADER + len, segmentBytes: size };
      off += HEADER + len;
    }
  }

  async #verifyFile(id: number, size?: number, validate?: (record: SpoolRecord) => void): Promise<number> {
    const fh = await this.#readOpen(this.#path(id));
    try {
      const end = size ?? (await fh.stat()).size;
      const known = this.#corruptions.get(id);
      if (known && (end < known.segmentBytes || end <= known.offset || (known.reason === 'invalid-json' && !validate))) {
        throw new SegmentCorruptionError(known.segment, known.offset, known.reason, known.segmentBytes);
      }
      for await (const record of this.#readRecords(fh, id, end)) {
        try { validate?.(record); }
        catch (e) {
          if (e instanceof SegmentCorruptionError) this.#fault(e.segment, e.offset, e.reason, e.segmentBytes);
          throw e;
        }
      }
      if (known && this.#corruptions.get(id) === known) this.#corruptions.delete(id);
      return end;
    } finally {
      await fh.close();
    }
  }

  get segments(): number[] { return [...this.#segments]; }
  get currentSegment(): number { return this.#currentId; }
  get corruption(): SegmentCorruptionInfo | null { return this.corruptions[0] ?? null; }
  get corruptions(): SegmentCorruptionInfo[] {
    return [...this.#corruptions.values()].sort((a, b) => a.segment - b.segment).map(info => ({ ...info }));
  }

  #readSnapshot(): Promise<ReadSnapshot> {
    // Capture only committed bytes while on the append queue. Appends after this
    // point may extend the file, but readers must never inspect their partial tail.
    const task = this.#chain.then(() => ({
      segments: [...this.#segments], currentId: this.#currentId, currentBytes: this.#currentBytes,
    }));
    this.#chain = task.catch(() => undefined);
    return task;
  }

  /** Maintenance retry: no progress changes, no writes, and no automatic skipping. */
  async verifySegment(id: number, validate?: (record: SpoolRecord) => void): Promise<number> {
    const snapshot = await this.#readSnapshot();
    if (!snapshot.segments.includes(id)) throw new SegmentLogError(`缓存分段 ${id} 不存在，无法确认修复`);
    return this.#verifyFile(id, id === snapshot.currentId ? snapshot.currentBytes : undefined, validate);
  }

  /** 全部段占用的字节数 */
  async totalBytes(): Promise<number> {
    let sum = 0;
    for (const id of this.#segments) {
      try { sum += (await this.#stat(this.#path(id))).size; }
      catch (e) {
        // A concurrently reclaimed segment may disappear after the list snapshot.
        // Missing current files and IO/permission failures are unknown capacity, never zero.
        if ((e as NodeJS.ErrnoException).code === 'ENOENT' && id !== this.#currentId
          && !this.#segments.includes(id)) continue;
        throw e;
      }
    }
    return sum;
  }

  /** 追加一条记录。串行执行，返回它的位置 */
  append(payload: Buffer): Promise<RecordRef> {
    if (this.#closed) return Promise.reject(new SegmentLogError('日志已关闭'));
    if (payload.length > 0xffff_ffff) return Promise.reject(new SegmentLogError('单条缓存记录超过格式允许的长度'));
    const task = this.#chain.then(async () => {
      if (this.#appendNeedsRoll || this.#corruptions.has(this.#currentId)
        || (this.#currentBytes > 0 && this.#currentBytes + HEADER + payload.length > this.maxSegmentBytes)) {
        await this.#roll();
      }
      const head = Buffer.alloc(HEADER);
      head.writeUInt32BE(payload.length, 0);
      head.writeUInt32BE(crc32(payload), 4);
      const at = this.#currentBytes;
      const record = Buffer.concat([head, payload]);
      try {
        let written = 0;
        while (written < record.length) {
          const { bytesWritten } = await this.#write(this.#handle!, record, written, record.length - written, at + written);
          if (bytesWritten === 0) throw new SegmentLogError('缓存记录写入未完成');
          written += bytesWritten;
        }
      } catch (e) {
        // If even stat fails, the suffix is uncertain: preserve it and never append
        // behind it. Keep the original IO error for the caller's failure semantics.
        this.#appendNeedsRoll = true;
        try {
          const size = (await this.#handle!.stat()).size;
          if (size > at) {
            this.#currentBytes = size;
            this.#fault(this.#currentId, at, 'unexpected-eof', size);
          } else {
            this.#appendNeedsRoll = false;
          }
        } catch {
          this.#fault(this.#currentId, at, 'unexpected-eof', at);
        }
        throw e;
      }
      this.#currentBytes += HEADER + payload.length;
      this.#scheduleFlush();
      return { segment: this.#currentId, offset: at };
    });
    this.#chain = task.catch(() => undefined);
    return task;
  }

  /*
   * 换段要么整个成功，要么状态不动。新段建不出来（EACCES、ENOSPC、ENOTDIR）时若先改了台账，
   * 会多出一个不存在的段：之后每次 metrics() 都因 ENOENT 失败，旧句柄又已关闭，目录恢复后也写不了。
   * 顺序：旧段先落盘（崩溃时不能出现「新段已在、旧段尾巴没落盘」，恢复会把它当成损坏），
   * 再建新段，最后关旧段、切换状态。
   */
  async #roll(): Promise<void> {
    await this.#handle?.sync();
    const nextId = this.#currentId + 1;
    const next = await open(this.#path(nextId), 'a+');
    try {
      await this.#handle?.close();
    } catch (e) {
      await next.close().catch(() => undefined);
      await unlink(this.#path(nextId)).catch(() => undefined);
      throw e;
    }
    this.#currentId = nextId;
    this.#segments.push(nextId);
    this.#currentBytes = 0;
    this.#handle = next;
    this.#appendNeedsRoll = false;
  }

  #scheduleFlush(): void {
    this.#dirty = true;
    if (this.#flushTimer !== undefined) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      /*
       * 定时刷盘没有调用方能 catch，所以失败一律交给 onFlushError。
       * 没配回调时至少打一条 error 日志 —— 绝不静默吞掉。
       */
      this.flush().then(
        () => { this.#flushBackoff = 0; },
        (e: Error) => {
          if (this.#onFlushError) this.#onFlushError(e);
          else console.error(`[alarm] 断网缓存刷盘失败：${e.message}`);
          /*
           * **必须显式重排**。`flush()` 失败时会重新标脏，但标脏本身不会
           * 排定时器 —— 只有 append 才会。不重排的话，磁盘临时故障之后
           * 这批数据就再也不会被尝试刷盘了，哪怕磁盘马上恢复。
           * 这个 bug 是被「刷盘失败后会重试」那条测试当场抓出来的。
           */
          this.#flushBackoff = Math.min(
            this.#flushBackoff === 0 ? this.flushIntervalMs : this.#flushBackoff * 2,
            MAX_FLUSH_BACKOFF_MS,
          );
          this.#scheduleFlush();
        },
      );
    }, this.#flushBackoff || this.flushIntervalMs);
    this.#flushTimer.unref?.();
  }

  /**
   * 立刻落盘。
   *
   * 失败时**重新标记为脏**并抛出：下一个刷盘周期会再试，而调用方（或
   * onFlushError）能知道这次没成。不重新标脏的话，一次失败之后这批数据
   * 就再也不会被尝试刷盘了。
   */
  async flush(): Promise<void> {
    if (!this.#dirty || !this.#handle) return;
    this.#dirty = false;
    try {
      await this.#fsync(this.#handle);
      this.#lastFlushError = undefined;
      this.#hasSuccessfulFlush = true;
    } catch (e) {
      this.#dirty = true;
      this.#lastFlushError = (e as Error).message;
      throw e;
    }
  }

  /** 最近一次刷盘失败的原因，供指标与诊断包展示；成功一次即清空 */
  get lastFlushError(): string | undefined {
    return this.#lastFlushError;
  }

  /** Evidence belongs to this open lifecycle; reading/reopening a file is not a write probe. */
  get hasSuccessfulFlush(): boolean { return this.#hasSuccessfulFlush; }

  /**
   * 从指定位置起顺序读。不给起点则从最旧的段开头读。
   *
   * 读到坏记录就**停在那里**而不是跳过：分段日志是顺序结构，
   * 跳过一条坏记录之后的偏移全是猜的，只会读出更多垃圾。
   */
  async *read(from?: RecordRef): AsyncGenerator<SpoolRecord> {
    const snapshot = await this.#readSnapshot();
    const startSeg = from?.segment ?? snapshot.segments[0] ?? snapshot.currentId;
    const known = this.corruption;
    if (known && (startSeg > known.segment || (startSeg === known.segment && (from?.offset ?? 0) > known.offset))) {
      throw new SegmentCorruptionError(known.segment, known.offset, known.reason, known.segmentBytes);
    }
    for (const id of snapshot.segments) {
      if (id < startSeg) continue;
      const off = id === startSeg ? (from?.offset ?? 0) : 0;
      let fh: FileHandle;
      try {
        fh = await this.#readOpen(this.#path(id));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT' && id !== this.#currentId
          && !this.#segments.includes(id)) continue;
        // Skipping an unreadable segment would advance the caller's ACK past data
        // that was never delivered. Preserve the read position by failing the round.
        throw e;
      }
      try {
        const size = id === snapshot.currentId ? snapshot.currentBytes : (await fh.stat()).size;
        const fault = this.#corruptions.get(id);
        if (fault && (size < fault.segmentBytes || size <= fault.offset)) {
          throw new SegmentCorruptionError(fault.segment, fault.offset, fault.reason, fault.segmentBytes);
        }
        // Rechecking a known fault must validate the complete segment before clearing
        // the marker. An early consumer break never reaches the clear below.
        for await (const record of this.#readRecords(fh, id, size, fault ? 0 : off)) {
          if (fault?.reason === 'invalid-json' && record.offset >= fault.offset) {
            throw new SegmentCorruptionError(fault.segment, fault.offset, fault.reason, fault.segmentBytes);
          }
          if (record.offset >= off) yield record;
        }
        if (fault && this.#corruptions.get(id) === fault) this.#corruptions.delete(id);
      } finally {
        await fh.close();
      }
    }
  }

  /** 整段回收。当前正在写的段不允许删 */
  async removeSegment(id: number): Promise<void> {
    const fault = this.#corruptions.get(id);
    if (fault) {
      const { segment, offset, reason, segmentBytes } = fault;
      throw new SegmentCorruptionError(segment, offset, reason, segmentBytes);
    }
    if (id === this.#currentId) throw new SegmentLogError(`段 ${id} 正在写入，不能回收`);
    try { await this.#unlink(this.#path(id)); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    this.#segments = this.#segments.filter((s) => s !== id);
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    await this.#chain.catch(() => undefined);
    await this.#handle?.sync().catch(() => undefined);
    await this.#handle?.close().catch(() => undefined);
    this.#handle = undefined;
  }
}
