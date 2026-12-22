/**
 * 点位历史 —— 断网期间现场也要能看趋势。
 *
 * 起因很具体：断网时最想看的恰恰是「刚才那半小时到底发生了什么」，而在此之前
 * 平台只存 `field_tag.last_value`（当前值），一断网就只剩一个孤零零的数。
 * spool 里确实压着数据，但它是只写只补传的顺序日志，查不了。
 *
 * ## 两条硬约束决定了这个模块的全部设计
 *
 * 1. **SD 卡写入量**。现场盒子多数跑在 SD 卡或廉价 eMMC 上，写放大直接折寿。
 *    所以「每来一个值就存一条」是不能接受的默认行为 —— 见 {@link shouldStore}。
 * 2. **磁盘容量**。按条数封顶而不是按天数，理由写在 db.ts 的 v11 迁移里：
 *    同样保留 7 天，10 个点位和 500 个点位差两个数量级，只有条数可预期。
 *
 * ## 明确不做的
 *
 * 不做降采样、不存聚合、不做压缩编码。那是时序库的活，而这里的定位是
 * 「现场排障时能翻回去看一眼」，不是历史数据仓库 —— 真要长期存储与分析，
 * 数据本来就该上云，那条路已经通了（微批 + 断网续传）。
 * 在边缘再造半个时序库，是拿最不该复杂的地方去承担最不必要的复杂度。
 *
 * 唯一的例外是 {@link ValueHistory.summary}：对**一个点位、一段区间**在读取时现算概况
 * （最小、最大、时间加权平均、各状态时长、空档），什么都不额外落盘。
 */
import type { Db } from '../db.ts';

export interface HistoryLimits {
  /**
   * 全库历史条数上限，超出后从最旧的开始丢。
   * 0 表示**关闭历史记录**（不是不限，是不记）—— 极低配设备可以这样。
   */
  maxRows: number;
  /**
   * 值没变时，最长多久也要留一个采样点（秒）。
   *
   * 为什么不是「值没变就永远不存」：那样一条恒定信号在图上会是一条从远古
   * 拉到现在的直线，看不出「这段时间它确实还在上报」。留个锚点才能区分
   * 「一直没变」和「早就没数据了」——现场判断设备死活靠的就是这个区别。
   */
  minGapSec: number;
}

export const DEFAULT_LIMITS: HistoryLimits = {
  // 每条约 100 字节（含索引），50 万条约 50 MB —— 边缘盒子扛得住的量级
  maxRows: 500_000,
  minGapSec: 300,
};

/** 上一条已存历史的快照，用来判断这次要不要落盘 */
export interface PrevSample {
  /** 上次记录的值（JSON 串），从未记过为 undefined */
  value?: string | undefined;
  quality?: string | undefined;
  /** 上次**存进历史**的时刻；只更新过当前值、没存过历史时为 undefined */
  histAt?: string | undefined;
}

/**
 * 要不要把这个采样点存进历史。
 *
 * 纯函数，没有 IO —— 这条策略是整个模块里最该被测透的部分，
 * 而它一旦要连着数据库才能测，就会变成没人愿意补用例的地方。
 *
 * 存的条件只有两个，满足其一即存：
 *   · **值或质量码变了** —— 变化才是信息
 *   · **距上次存历史超过 minGapSec** —— 给恒定信号留锚点，见 minGapSec 的说明
 */
export function shouldStore(
  prev: PrevSample, next: { value: string; quality: string; at: string },
  limits: HistoryLimits = DEFAULT_LIMITS,
): boolean {
  if (limits.maxRows <= 0) return false;
  if (prev.value !== next.value || prev.quality !== next.quality) return true;
  if (!prev.histAt) return true;
  const gapMs = Date.parse(next.at) - Date.parse(prev.histAt);
  // 时间解析不出来时宁可存 —— 漏存是丢信息，多存只是多占一点空间
  if (Number.isNaN(gapMs)) return true;
  return gapMs >= limits.minGapSec * 1000;
}

export interface SeriesPoint {
  at: string;
  value: unknown;
  quality: string;
}

export interface SeriesResult {
  points: SeriesPoint[];
  /** 全库最早一条的时刻。界面据此说明「只有最近这些数据」，不让人以为看到的是全部 */
  oldest: string | null;
  /** 当前总条数与上限，让人看得见「还能存多久」 */
  rows: number;
  maxRows: number;
}

/** 区间概况里一个数值的极值与出现时刻 */
export interface SeriesExtreme {
  value: number;
  at: string;
}

/**
 * 一个点位在 [since, until] 内的概况。
 *
 * 历史只在值变化或隔够 minGapSec 时才存，所以每条样本代表「从这一刻起一直是这个值」。
 * 但不能无限相信它：值不变时最迟 minGapSec 也会留一条锚点，超过 1.5 倍还没有下一条，
 * 说明中间根本没收到数据 —— 这段算空档（gapSec），不拿上一个值去填。
 */
export interface SeriesSummary {
  since: string;
  until: string;
  /** 区间内存下的样本条数（不含 carriedIn） */
  samples: number;
  /** 质量为 good 的值是什么类型；一个 good 的数值、开关量或字符串都没有时为 none */
  valueType: 'number' | 'boolean' | 'string' | 'mixed' | 'none';
  /** 区间开始前的最后一条：它的值在区间开头仍然有效 */
  carriedIn: SeriesPoint | null;
  first: SeriesPoint | null;
  last: SeriesPoint | null;
  /** 数值型才有；含 carriedIn（它是区间开头实际生效的值） */
  min: SeriesExtreme | null;
  max: SeriesExtreme | null;
  /** 时间加权平均，只算质量 good 的数值时段 */
  mean: number | null;
  /** 开关量 / 状态字：各值累计时长（秒），从长到短，最多 20 项 */
  states: Array<{ value: unknown; sec: number }> | null;
  /** 质量 good 的时长、质量不好的时长、没有数据的时长（秒），三者之和等于区间长度 */
  goodSec: number;
  badSec: number;
  gapSec: number;
  /**
   * 一条样本最多被信多久（秒）；每个值都存（minGapSec 为 0）时为 null，表示一直信到下一条。
   * 最后一条另外不超过该点位最后一次收到值的时刻。
   */
  holdSec: number | null;
  /** 全库最早一条的时刻：早于它的数据已被裁剪 */
  oldest: string | null;
}

/** 区间内样本太多，不在请求里现算 */
export class HistoryRangeError extends Error {}

const SUMMARY_MAX_ROWS = 200_000;
const STATES_MAX = 20;

function parseStored(value: string | null): unknown {
  try { return value === null ? null : JSON.parse(value); } catch { return value; }
}

export class ValueHistory {
  #db: Db;
  #limits: HistoryLimits;
  /** 距上次清理写了多少条。攒够一批才清一次，不必每条都算 */
  #sincePrune = 0;

  constructor(db: Db, limits: HistoryLimits = DEFAULT_LIMITS) {
    this.#db = db;
    this.#limits = { ...limits };
  }

  get enabled(): boolean {
    return this.#limits.maxRows > 0;
  }

  get limits(): HistoryLimits {
    return { ...this.#limits };
  }

  get rows(): number {
    return (this.#db.prepare('SELECT COUNT(*) AS n FROM field_value_history').get() as { n: number }).n;
  }

  /** Runtime policy changes do not prune existing history. Zero only pauses new records. */
  configure(limits: HistoryLimits): void {
    if (!Number.isSafeInteger(limits.maxRows) || limits.maxRows < 0
      || !Number.isSafeInteger(limits.minGapSec) || limits.minGapSec < 0) {
      throw new Error('历史策略必须为非负整数');
    }
    this.#limits = { ...limits };
  }

  /**
   * 追加一条。调用方**必须**先用 shouldStore 判断过 ——
   * 这里不重复判断是为了让「读上一条」只发生一次（调用方本来就要读）。
   */
  append(
    instanceId: string, nodeId: string, tagId: string,
    p: { at: string; value: string; quality: string },
    serviceCode = '',
  ): void {
    if (!this.enabled) return;
    this.#db.prepare(
      `INSERT INTO field_value_history (instance_id, node_id, tag_id, at, value, quality, service_code)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(instanceId, nodeId, tagId, p.at, p.value, p.quality, serviceCode);
    this.#sincePrune += 1;
  }

  /** 某一时刻（含）之前最近的一条。补传的数据按自己的时刻插进去，要和前一条比，而不是和当前值比。 */
  before(instanceId: string, nodeId: string, tagId: string, serviceCode: string, at: string):
    { at: string; value: string | null; quality: string } | undefined {
    return this.#db.prepare(
      `SELECT at, value, quality FROM field_value_history
        WHERE instance_id = ? AND node_id = ? AND tag_id = ? AND service_code = ? AND at <= ?
        ORDER BY at DESC, rowid DESC LIMIT 1`,
    ).get(instanceId, nodeId, tagId, serviceCode, at) as { at: string; value: string | null; quality: string } | undefined;
  }

  /**
   * 超量裁剪，丢最旧的。
   *
   * 按 rowid 删而不是按 `at`：rowid 就是插入顺序，天然有序且不需要额外索引，
   * 而 `at` 是调用方给的，可能乱序（补传的数据带的是采集时刻）。
   * 这里要的是「丢掉最早写进来的」，rowid 正好是这个语义。
   *
   * 攒够 `every` 条才真的执行一次 —— 每条都算一次 COUNT(*) 是纯浪费。
   */
  prune(every = 1000): number {
    if (!this.enabled) return 0;
    if (this.#sincePrune < every) return 0;
    this.#sincePrune = 0;

    const { n } = this.#db.prepare('SELECT COUNT(*) AS n FROM field_value_history')
      .get() as { n: number };
    const excess = n - this.#limits.maxRows;
    if (excess <= 0) return 0;
    const info = this.#db.prepare(
      `DELETE FROM field_value_history WHERE rowid IN (
         SELECT rowid FROM field_value_history ORDER BY rowid LIMIT ?
       )`,
    ).run(excess);
    return info.changes;
  }

  /**
   * 取一个点位的一段历史，**时间正序**（画图直接用，不必再排）。
   *
   * `limit` 是硬上限：一次给出上万个点，浏览器画不动、传输也慢，
   * 而现场看趋势并不需要那个分辨率。
   */
  series(
    q: { instanceId: string; nodeId: string; tagId: string; serviceCode?: string | undefined;
         since?: string | undefined; until?: string | undefined; limit?: number },
  ): SeriesResult {
    const limit = Math.min(Math.max(q.limit ?? 500, 1), 5000);
    const rows = this.#db.prepare(
      `SELECT at, value, quality FROM field_value_history
        WHERE instance_id = ? AND node_id = ? AND tag_id = ? AND service_code = ?
          AND (? IS NULL OR at >= ?) AND (? IS NULL OR at <= ?)
        ORDER BY at DESC LIMIT ?`,
    ).all(
      q.instanceId, q.nodeId, q.tagId, q.serviceCode ?? '',
      q.since ?? null, q.since ?? null,
      q.until ?? null, q.until ?? null,
      limit,
    ) as Array<{ at: string; value: string | null; quality: string }>;

    const points = rows.reverse().map((r) => ({
      at: r.at,
      // 存进去时是 JSON，取出来还原；坏数据不该让整段查询失败
      value: ((): unknown => {
        try { return r.value === null ? null : JSON.parse(r.value); } catch { return r.value; }
      })(),
      quality: r.quality,
    }));

    const stat = this.#db.prepare(
      'SELECT COUNT(*) AS n, MIN(at) AS oldest FROM field_value_history',
    ).get() as { n: number; oldest: string | null };

    return { points, oldest: stat.oldest, rows: stat.n, maxRows: this.#limits.maxRows };
  }

  /**
   * 一个点位在 [since, until] 内的概况，见 {@link SeriesSummary}。
   *
   * 区间内样本超过 `maxRows`（默认 20 万）时抛 {@link HistoryRangeError}：
   * 这是在请求线程里同步算的，宁可让调用方缩小范围，也不让一次查询卡住 Manager。
   */
  summary(
    q: { instanceId: string; nodeId: string; tagId: string; serviceCode?: string | undefined;
         since: string; until: string; maxRows?: number },
  ): SeriesSummary {
    const key = [q.instanceId, q.nodeId, q.tagId, q.serviceCode ?? ''] as const;
    const where = 'instance_id = ? AND node_id = ? AND tag_id = ? AND service_code = ?';
    const startMs = Date.parse(q.since);
    const endMs = Date.parse(q.until);
    const count = (this.#db.prepare(`SELECT COUNT(*) AS n FROM field_value_history WHERE ${where} AND at >= ? AND at <= ?`)
      .get(...key, q.since, q.until) as { n: number }).n;
    const cap = q.maxRows ?? SUMMARY_MAX_ROWS;
    if (count > cap) throw new HistoryRangeError(`区间内有 ${count} 条样本，超过单次概况上限 ${cap} 条，请缩小时间范围`);

    type Row = { at: string; value: string | null; quality: string };
    const before = this.#db.prepare(`SELECT at, value, quality FROM field_value_history WHERE ${where} AND at < ? ORDER BY at DESC LIMIT 1`)
      .get(...key, q.since) as Row | undefined;
    const inRange = this.#db.prepare(`SELECT at, value, quality FROM field_value_history WHERE ${where} AND at >= ? AND at <= ? ORDER BY at ASC`)
      .iterate(...key, q.since, q.until) as Iterable<Row>;

    const holdMs = this.#limits.minGapSec > 0 ? this.#limits.minGapSec * 1500 : Infinity;
    // 最后一段不能比「最后一次收到值」更长：值不变时不入历史，但当前值表照样记下收到的时刻
    const arrival = this.#db.prepare('SELECT last_at AS at FROM field_tag WHERE instance_id = ? AND node_id = ? AND tag_id = ? AND service_code = ?')
      .get(...key) as { at: string | null } | undefined;
    const lastArrivalMs = arrival?.at ? Date.parse(arrival.at) : NaN;
    let goodMs = 0, badMs = 0, numericMs = 0, weighted = 0;
    let min: SeriesExtreme | null = null, max: SeriesExtreme | null = null;
    const kinds = new Set<'number' | 'boolean' | 'string'>();
    const states = new Map<string, { value: unknown; ms: number }>();
    let first: SeriesPoint | null = null, last: SeriesPoint | null = null, samples = 0;

    let current: SeriesPoint | null = before ? { at: before.at, value: parseStored(before.value), quality: before.quality } : null;
    const close = (nextMs: number, final = false) => {
      if (!current) return;
      const atMs = Date.parse(current.at);
      const from = Math.max(atMs, startMs);
      const heard = final && lastArrivalMs >= atMs ? lastArrivalMs : Infinity;
      const to = Math.min(nextMs, atMs + holdMs, endMs, heard);
      const ms = Math.max(0, to - from);
      const value = current.value;
      const good = current.quality === 'good';
      if (good && typeof value === 'number' && Number.isFinite(value)) {
        kinds.add('number');
        // 区间开头带进来的值只有真的延续进区间才算数
        if (ms > 0 || atMs >= startMs) {
          if (!min || value < min.value) min = { value, at: current.at };
          if (!max || value > max.value) max = { value, at: current.at };
        }
        numericMs += ms; weighted += value * ms;
      } else if (good && (typeof value === 'boolean' || typeof value === 'string')) {
        kinds.add(typeof value as 'boolean' | 'string');
        const stateKey = JSON.stringify(value);
        const state = states.get(stateKey) ?? { value, ms: 0 };
        state.ms += ms; states.set(stateKey, state);
      }
      if (good) goodMs += ms; else badMs += ms;
    };
    for (const row of inRange) {
      close(Date.parse(row.at));
      current = { at: row.at, value: parseStored(row.value), quality: row.quality };
      first ??= current;
      last = current;
      samples++;
    }
    close(endMs, true);

    const valueType: SeriesSummary['valueType'] = kinds.size === 0 ? 'none' : kinds.size > 1 ? 'mixed' : [...kinds][0]!;
    const totalMs = Math.max(0, endMs - startMs);
    const sec = (ms: number) => Math.round(ms) / 1000;
    const oldest = (this.#db.prepare('SELECT MIN(at) AS oldest FROM field_value_history').get() as { oldest: string | null }).oldest;
    return {
      since: q.since, until: q.until, samples, valueType,
      carriedIn: before ? { at: before.at, value: parseStored(before.value), quality: before.quality } : null,
      first, last,
      min: valueType === 'number' || valueType === 'mixed' ? min : null,
      max: valueType === 'number' || valueType === 'mixed' ? max : null,
      mean: numericMs > 0 ? weighted / numericMs : null,
      states: valueType === 'boolean' || valueType === 'string'
        ? [...states.values()].sort((a, b) => b.ms - a.ms).slice(0, STATES_MAX).map((s) => ({ value: s.value, sec: sec(s.ms) }))
        : null,
      goodSec: sec(goodMs), badSec: sec(badMs), gapSec: sec(Math.max(0, totalMs - goodMs - badMs)),
      holdSec: Number.isFinite(holdMs) ? holdMs / 1000 : null,
      oldest,
    };
  }
}

/** 从环境变量读限额。给的值非法时用默认值并留一条警告，而不是让进程起不来 */
export function limitsFromEnv(env: NodeJS.ProcessEnv = process.env): HistoryLimits {
  const num = (raw: string | undefined, fallback: number, name: string): number => {
    if (raw === undefined || raw.trim() === '') return fallback;
    const v = Number(raw);
    if (!Number.isInteger(v) || v < 0) {
      console.warn(`[warn] ${name}=${raw} 非法（要非负整数），按默认值 ${fallback} 处理`);
      return fallback;
    }
    return v;
  };
  return {
    maxRows: num(env['EDGE_HISTORY_MAX_ROWS'], DEFAULT_LIMITS.maxRows, 'EDGE_HISTORY_MAX_ROWS'),
    minGapSec: num(env['EDGE_HISTORY_MIN_GAP_SEC'], DEFAULT_LIMITS.minGapSec, 'EDGE_HISTORY_MIN_GAP_SEC'),
  };
}
