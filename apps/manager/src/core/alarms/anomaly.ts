/**
 * 点位异常检测（B2）：不配阈值，按点位自己的「正常样子」判断异常。
 *
 * 这里只有纯计算和一份可序列化的小状态，不碰数据库、不管告警状态机 ——
 * 触发 / 恢复 / 确认 / 抑制仍走 service.ts 的同一套流程，异常检测只是又一种「这个值算不算异常」。
 *
 * 三个检测器，都只看数值点位：
 *   - 突变 spike：现值偏离最近几个样本的中位数太多。偏离要同时超过
 *     「灵敏度 × 噪声尺度（最近 120 个样本相邻差分的 MAD）」和「平时每天最大偏离 × 系数」——
 *     前者挡住噪声，后者挡住设备启停这类每天都有的正常大跳变；从没见过的值另按学到的全天范围判断。
 *   - 卡死 stuck：平时会变的点位，样本照常上来但值长时间不变。
 *     与 B1「失联」不同：失联是收不到样本，卡死是收得到、但值不动。
 *     停机时常驻的值（学习期出现过长时间停留的值，例如电流 0）不算卡死。
 *   - 时段偏离 profile：按小时分桶，现值超出最近 14 天这个钟点的范围，再加全天波动幅度的一定比例。
 *
 * 学习：一份固定大小的基线（变化间隔分布、最小步长、停留值、最近 15 天每小时最小 / 最大、每天最大偏离）。
 * 告警或待触发、抑制期间调用方传 learn=false，不把故障学成常态。突变窗口不受影响 ——
 * 它是「最近的样子」，持续的电平变化本来就应该慢慢变成新的近况。
 *
 * 结果三态与 rules.ts 一致：true 异常、false 正常、null 不知道（学习未满、值不是数、时间倒退），
 * 不知道既不触发也不恢复。
 *
 * 累计量（学习期只增不减，如电度）对「每分钟增量」做突变与时段检测；卡死看原值，
 * 但学习期出现过的最长不变时段（夜里停机）之内不算卡死。
 * 开关量 / 枚举（不同值不超过 3 个）和常量不支持，提示改用阈值规则。
 */

export type AnomalyDetector = 'spike' | 'stuck' | 'profile';
export type AnomalySensitivity = 'low' | 'medium' | 'high';
export type PointClass = 'learning' | 'analog' | 'counter' | 'discrete' | 'constant';
export const ANOMALY_DETECTORS: readonly AnomalyDetector[] = ['spike', 'stuck', 'profile'];
export const ANOMALY_SENSITIVITIES: readonly AnomalySensitivity[] = ['low', 'medium', 'high'];

/** 灵敏度的含义：z 稳健分数下限、相对平时最大偏离的倍数、时段余量占全天波动的比例、卡死相对平时变化间隔的倍数 */
export const TUNING: Record<AnomalySensitivity, { z: number; dev: number; margin: number; stuck: number }> = {
  high: { z: 4, dev: 1.2, margin: 0.15, stuck: 6 },
  medium: { z: 6, dev: 1.5, margin: 0.25, stuck: 10 },
  low: { z: 8, dev: 2, margin: 0.4, stuck: 15 },
};

export const WINDOW = 120;
export const MIN_WINDOW = 30;
/** 突变的参照值取最近几个样本的中位数 */
export const REF = 5;
/** 突变与卡死：学满一天 */
export const LEARN_MS = 86_400_000;
/** 时段偏离：之前至少 7 天有数据，且这个钟点至少 5 天有数据 */
export const PROFILE_DAYS = 7;
export const PROFILE_MIN_HOURS = 5;
export const KEEP_DAYS = 14;
export const MIN_CHANGES = 20;
export const STUCK_FLOOR_MS = 600_000;
/** 学习期在同一个值上停留这么久，就把它当作停机时的常驻值 */
export const REST_MS = 600_000;
const GAP_BUCKETS = 24;
const MAX_REST = 3;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface DayStats {
  /** 本地日序号（自 1970-01-01 起的天数） */
  d: number;
  /** 当天相对滑动中位数的最大偏离 */
  x: number;
  /** 每小时信号的 [最小, 最大]；没有数据的钟点为 null */
  h: Array<[number, number] | null>;
}

/** 持久化的基线。字段名短，是因为它按点位整份存成 JSON */
export interface Baseline {
  v: 1;
  startedAt: number;
  samples: number;
  lastAt: number | null;
  lastValue: number | null;
  lastChangeAt: number | null;
  changes: number;
  ups: number;
  downs: number;
  /** 见过的不同值，最多记 4 个；满 4 个说明不是开关量 / 枚举 */
  distinct: number[];
  /** 最小的非零变化步长；0 表示还没见过变化 */
  minStep: number;
  /** 两次变化之间间隔（秒）的 log2 直方图 */
  gaps: number[];
  /** 停机常驻值：[值, 出现次数] */
  rest: Array<[number, number]>;
  /** 学习期最长的不变时段（毫秒） */
  flat: number;
  /** days 里记的是原值（value）还是每分钟增量（rate）；判断改变时清空重学，两种数不能混在一个范围里 */
  basis: 'value' | 'rate' | null;
  days: DayStats[];
}

export interface AnomalyVerdict {
  bad: boolean | null;
  detector?: AnomalyDetector;
  expected?: { low: number; high: number };
  score?: number;
  message?: string;
}

export interface ObserveOptions {
  learn: boolean;
  detectors: readonly AnomalyDetector[];
  sensitivity: AnomalySensitivity;
  /** 卡死计时的下限（通常是本次启动时刻）：Manager 停机期间看不到变化不是设备的错 */
  since?: number;
}

export interface Readiness {
  pointClass: PointClass;
  samples: number;
  learnedMs: number;
  learnedDays: number;
  spike: boolean;
  stuck: boolean;
  profile: boolean;
}

export type LocalClock = (ms: number) => { day: number; hour: number };

/** 按网关本地时区分日、分钟点：进程的 TZ 就是网关时区（容器里由 TZ 环境变量给定） */
export const systemClock: LocalClock = (ms) => {
  const local = ms - new Date(ms).getTimezoneOffset() * 60_000;
  return { day: Math.floor(local / DAY_MS), hour: Math.floor((((local % DAY_MS) + DAY_MS) % DAY_MS) / HOUR_MS) };
};
export const utcClock: LocalClock = (ms) => ({ day: Math.floor(ms / DAY_MS), hour: Math.floor((((ms % DAY_MS) + DAY_MS) % DAY_MS) / HOUR_MS) });

export function newBaseline(startedAt: number): Baseline {
  return {
    v: 1, startedAt, samples: 0, lastAt: null, lastValue: null, lastChangeAt: null, changes: 0, ups: 0, downs: 0,
    distinct: [], minStep: 0, gaps: new Array<number>(GAP_BUCKETS).fill(0), rest: [], flat: 0, basis: null, days: [],
  };
}

const finiteOrNull = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value));
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** 读回持久化的基线。形状不对就从头学 —— 半截基线比没有基线更糟 */
export function parseBaseline(text: string | null | undefined, now: number): Baseline {
  if (!text) return newBaseline(now);
  try {
    const b = JSON.parse(text) as Baseline;
    const ok = b && b.v === 1 && finite(b.startedAt) && finite(b.samples) && finiteOrNull(b.lastAt) && finiteOrNull(b.lastValue)
      && finiteOrNull(b.lastChangeAt) && finite(b.changes) && finite(b.ups) && finite(b.downs) && Array.isArray(b.distinct)
      && b.distinct.length <= 4 && b.distinct.every(finite) && finite(b.minStep) && Array.isArray(b.gaps) && b.gaps.length === GAP_BUCKETS
      && b.gaps.every(finite) && Array.isArray(b.rest) && b.rest.length <= MAX_REST
      && b.rest.every((r) => Array.isArray(r) && r.length === 2 && finite(r[0]) && finite(r[1])) && finite(b.flat)
      && (b.basis === null || b.basis === 'value' || b.basis === 'rate')
      && Array.isArray(b.days) && b.days.length <= KEEP_DAYS + 1
      && b.days.every((d) => d && finite(d.d) && finite(d.x) && Array.isArray(d.h) && d.h.length === 24
        && d.h.every((c) => c === null || (Array.isArray(c) && c.length === 2 && finite(c[0]) && finite(c[1]))));
    return ok ? b : newBaseline(now);
  } catch { return newBaseline(now); }
}

export function classify(b: Baseline, at: number): PointClass {
  if (at - b.startedAt < LEARN_MS) return 'learning';
  if (b.changes === 0) return 'constant';
  if (b.distinct.length <= 3) return 'discrete';
  // 累计量：几乎只增不减；允许偶尔清零 / 翻转
  if (b.ups >= 10 && b.downs <= Math.max(1, b.ups * 0.01)) return 'counter';
  return 'analog';
}

/**
 * 信号口径：模拟量看原值，累计量看每分钟增量。学习期按目前看到的变化先猜一个，
 * 变化太少或可能是开关量时不记（null）。
 */
export function basisOf(b: Baseline, cls: PointClass): 'value' | 'rate' | null {
  if (cls === 'analog') return 'value';
  if (cls === 'counter') return 'rate';
  if (cls !== 'learning' || b.changes < 10 || b.distinct.length <= 3) return null;
  return b.ups >= 10 && b.downs <= Math.max(1, b.ups * 0.01) ? 'rate' : 'value';
}

/** 变化间隔的 95 分位（秒），取所在桶的上沿：宁可把卡死判得晚一点 */
export function gapP95(b: Baseline): number | null {
  const total = b.gaps.reduce((sum, n) => sum + n, 0);
  if (total === 0) return null;
  let seen = 0;
  for (let i = 0; i < b.gaps.length; i++) {
    seen += b.gaps[i]!;
    if (seen >= total * 0.95) return 2 ** (i + 1);
  }
  return 2 ** GAP_BUCKETS;
}

const sig4 = (n: number) => Number(n.toPrecision(4));
export function durationText(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 120) return `${s} 秒`;
  const m = Math.round(s / 60);
  if (m < 120) return `${m} 分钟`;
  return `${sig4(m / 60)} 小时`;
}

function median(sorted: Float64Array, n: number): number {
  const mid = n >> 1;
  return n % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
/** 已排序数组相对中位数的偏离中位数（MAD），从中间往两边归并，O(n) */
function mad(sorted: Float64Array, n: number, m: number): number {
  let lo = (n >> 1) - 1, hi = n >> 1;
  const want = (n >> 1) + 1;
  let k = 0, last = 0, prev = 0;
  while (k < want) {
    const left = lo >= 0 ? m - sorted[lo]! : Infinity;
    const right = hi < n ? sorted[hi]! - m : Infinity;
    prev = last;
    if (left <= right) { last = left; lo--; } else { last = right; hi++; }
    k++;
  }
  return n % 2 ? last : (prev + last) / 2;
}

/** 一个点位的模型：持久化基线 + 内存里最近 WINDOW 个样本 */
export class PointModel {
  readonly baseline: Baseline;
  readonly #clock: LocalClock;
  readonly #at = new Float64Array(WINDOW + 1);
  readonly #value = new Float64Array(WINDOW + 1);
  readonly #series = new Float64Array(WINDOW + 1);
  readonly #sorted = new Float64Array(WINDOW + 1);
  #head = 0;
  #size = 0;
  /** 连续多少个样本与上一个完全相同 */
  #same = 0;
  /** 基线自上次保存后是否改过 */
  dirty = false;

  constructor(baseline: Baseline, clock: LocalClock = systemClock) {
    this.baseline = baseline;
    this.#clock = clock;
  }

  get windowSize(): number { return this.#size; }

  #push(at: number, value: number): void {
    this.#at[this.#head] = at;
    this.#value[this.#head] = value;
    this.#head = (this.#head + 1) % (WINDOW + 1);
    if (this.#size < WINDOW + 1) this.#size++;
  }

  /** 重启后用历史里的最近样本把突变窗口补起来（按时间正序传入）。不学习、不判定 */
  warm(samples: ReadonlyArray<{ at: number; value: number }>): void {
    for (const s of samples.slice(-(WINDOW + 1))) if (Number.isFinite(s.at) && Number.isFinite(s.value)) this.#push(s.at, s.value);
  }

  /** 每分钟增量的量化步长：原值步长除以典型采样间隔 */
  #quantum(basis: 'value' | 'rate', dtMinutes: number): number {
    if (basis === 'value') return this.baseline.minStep;
    return dtMinutes > 0 ? this.baseline.minStep / dtMinutes : 0;
  }

  /**
   * 窗口统计。模拟量看原值，累计量看相邻样本之间的每分钟增量（清零那一段不算）。
   * - 参照值 ref：最近 REF 个样本的中位数 —— 单点毛刺带不偏它，趋势和换档它几个样本就跟上；
   * - 噪声尺度 scale：窗口内相邻差分的 MAD —— 液位灌放、日周期这类趋势不会把噪声估大。
   *   直接用原值的 MAD 会把整段趋势当成噪声，趋势明显的点位上突变检测形同虚设。
   */
  #window(basis: 'value' | 'rate' | null): { ref: number; scale: number; n: number } {
    if (basis === null) return { ref: 0, scale: 0, n: 0 };
    let n = 0;
    const start = (this.#head - this.#size + (WINDOW + 1)) % (WINDOW + 1);
    let dtSum = 0, dtN = 0;
    for (let i = 0; i < this.#size; i++) {
      const idx = (start + i) % (WINDOW + 1);
      if (basis === 'rate') {
        if (i === 0) continue;
        const p = (idx + WINDOW) % (WINDOW + 1);
        const dt = (this.#at[idx]! - this.#at[p]!) / 60_000, dv = this.#value[idx]! - this.#value[p]!;
        if (!(dt > 0) || dv < 0) continue;
        this.#series[n++] = dv / dt;
        dtSum += dt; dtN++;
      } else this.#series[n++] = this.#value[idx]!;
    }
    if (n < MIN_WINDOW) return { ref: 0, scale: 0, n };
    const k = Math.min(REF, n);
    for (let i = 0; i < k; i++) this.#sorted[i] = this.#series[n - k + i]!;
    const ref = median(this.#sorted.subarray(0, k).sort(), k);
    for (let i = 1; i < n; i++) this.#sorted[i - 1] = this.#series[i]! - this.#series[i - 1]!;
    const diffs = this.#sorted.subarray(0, n - 1).sort();
    const scale = Math.max(1.4826 * mad(diffs, n - 1, median(diffs, n - 1)), this.#quantum(basis, dtN ? dtSum / dtN : 0), 1e-9 * Math.max(1, Math.abs(ref)));
    return { ref, scale, n };
  }

  #signal(basis: 'value' | 'rate' | null, at: number, value: number): number | null {
    if (basis === null) return null;
    if (basis === 'value') return value;
    const b = this.baseline;
    if (b.lastAt === null || b.lastValue === null) return null;
    const dt = (at - b.lastAt) / 60_000, dv = value - b.lastValue;
    return dt > 0 && dv >= 0 ? dv / dt : null;
  }

  pointClass(at: number): PointClass { return classify(this.baseline, at); }

  readiness(at: number): Readiness {
    const b = this.baseline, cls = classify(b, at), supported = cls === 'analog' || cls === 'counter';
    const { day } = this.#clock(at);
    const previous = b.days.filter((d) => d.d < day && d.d >= day - KEEP_DAYS).length;
    return {
      pointClass: cls, samples: b.samples, learnedMs: Math.max(0, at - b.startedAt), learnedDays: previous,
      spike: supported && b.days.some((d) => d.d < day && d.x > 0),
      stuck: supported && b.changes >= MIN_CHANGES,
      profile: supported && previous >= PROFILE_DAYS,
    };
  }

  /**
   * 某个时刻所在钟点的正常范围：之前 14 天这个钟点及前后各一小时的 [最小, 最大]，两边各放全天波动幅度的一定比例。
   * 带上相邻钟点，是因为启停时刻每天会差个把小时，没有日周期的点位（压力、流量）单看一个钟点样本又太少。
   * 学得不够时返回 null。累计量返回的是每分钟增量的范围。
   */
  envelope(at: number, sensitivity: AnomalySensitivity = 'medium'): { low: number; high: number; days: number } | null {
    const b = this.baseline, cls = classify(b, at);
    if (cls !== 'analog' && cls !== 'counter') return null;
    const { day, hour } = this.#clock(at);
    const previous = b.days.filter((d) => d.d < day && d.d >= day - KEEP_DAYS);
    if (previous.length < PROFILE_DAYS) return null;
    let low = Infinity, high = -Infinity, cells = 0, gLow = Infinity, gHigh = -Infinity;
    for (const d of previous) {
      for (let h = 0; h < 24; h++) {
        const c = d.h[h];
        if (!c) continue;
        if (c[0] < gLow) gLow = c[0];
        if (c[1] > gHigh) gHigh = c[1];
      }
      let seen = false;
      for (const h of [(hour + 23) % 24, hour, (hour + 1) % 24]) {
        const c = d.h[h];
        if (!c) continue;
        seen = true; low = Math.min(low, c[0]); high = Math.max(high, c[1]);
      }
      if (seen) cells++;
    }
    if (cells < PROFILE_MIN_HOURS) return null;
    const margin = TUNING[sensitivity].margin * Math.max(gHigh - gLow, high - low, this.#quantum(cls === 'counter' ? 'rate' : 'value', 1));
    return { low: low - margin, high: high + margin, days: cells };
  }

  /** 平时每天最大偏离：之前各天的中位数，偶尔一天的异常不会把门槛抬高 */
  #normalDeviation(day: number): number | null {
    const xs = this.baseline.days.filter((d) => d.d < day && d.x > 0).map((d) => d.x).sort((a, b) => a - b);
    if (!xs.length) return null;
    return xs.length % 2 ? xs[xs.length >> 1]! : (xs[(xs.length >> 1) - 1]! + xs[xs.length >> 1]!) / 2;
  }

  #stuck(at: number, value: number, cls: PointClass, options: ObserveOptions): AnomalyVerdict {
    const b = this.baseline, t = TUNING[options.sensitivity];
    if (b.changes < MIN_CHANGES || b.lastValue === null) return { bad: null };
    if (value !== b.lastValue) return { bad: false };
    const gap = gapP95(b);
    if (gap === null) return { bad: null };
    let limit = Math.max(t.stuck * gap * 1000, STUCK_FLOOR_MS);
    if (cls === 'counter') limit = Math.max(limit, b.flat * 1.5);
    else if (b.rest.some(([r]) => r === value)) return { bad: false };
    const run = at - Math.max(b.lastChangeAt ?? at, options.since ?? -Infinity);
    if (run <= limit) return { bad: false };
    return {
      bad: true, detector: 'stuck', score: sig4(run / limit), expected: { low: value, high: value },
      message: `卡死：平时约 ${durationText(gap * 1000)} 内会变化，已 ${durationText(run)} 不变（${sig4(value)}）`,
    };
  }

  /** 学到的全天范围（各天各小时的最小 / 最大），含当天 */
  #range(): { low: number; high: number } | null {
    let low = Infinity, high = -Infinity;
    for (const d of this.baseline.days) for (const c of d.h) if (c) { if (c[0] < low) low = c[0]; if (c[1] > high) high = c[1]; }
    return low <= high ? { low, high } : null;
  }

  /**
   * 突变要同时满足两条：偏离超过「灵敏度 × 稳健标准差」，且落在「近期正常带」之外。
   * 近期正常带 = 中位数 ± max(灵敏度 × 稳健标准差, 系数 × 平时每天最大偏离)；
   * 近期中位数本身在学到的全天范围内时，再与「全天范围 ± 余量」取交集 ——
   * 启停设备每天都有 0 ↔ 50 的大跳变，光看偏离会放过运行中跳到 115 这种从没见过的值。
   * 中位数已经跑到全天范围外（工况整体换了档）时不取交集，否则新工况会一直被当成突变、永远学不进去。
   */
  #spike(at: number, signal: number | null, stats: { ref: number; scale: number; n: number }, cls: PointClass, options: ObserveOptions): AnomalyVerdict {
    if (signal === null || stats.n < MIN_WINDOW) return { bad: null };
    const normal = this.#normalDeviation(this.#clock(at).day);
    if (normal === null) return { bad: null };
    const t = TUNING[options.sensitivity];
    const noise = t.z * stats.scale;
    const reach = Math.max(noise, t.dev * normal);
    let low = stats.ref - reach, high = stats.ref + reach;
    const range = this.#range();
    if (range) {
      const margin = t.margin * Math.max(range.high - range.low, stats.scale);
      if (stats.ref >= range.low - margin && stats.ref <= range.high + margin) {
        low = Math.max(low, range.low - margin);
        high = Math.min(high, range.high + margin);
      }
    }
    const deviation = Math.abs(signal - stats.ref);
    if (deviation <= noise || (signal >= low && signal <= high)) return { bad: false };
    const unit = cls === 'counter' ? '（每分钟增量）' : '';
    const shown = { low: sig4(low), high: sig4(high) };
    return {
      bad: true, detector: 'spike', score: sig4(signal > high ? 1 + (signal - high) / Math.max(high - stats.ref, Number.EPSILON) : 1 + (low - signal) / Math.max(stats.ref - low, Number.EPSILON)),
      expected: shown,
      message: `突变${unit}：现值 ${sig4(signal)}，近期正常 ${shown.low}—${shown.high}`,
    };
  }

  #profile(at: number, signal: number | null, cls: PointClass, options: ObserveOptions): AnomalyVerdict {
    if (signal === null) return { bad: null };
    const band = this.envelope(at, options.sensitivity);
    if (!band) return { bad: null };
    if (signal >= band.low && signal <= band.high) return { bad: false };
    const width = Math.max(band.high - band.low, Number.EPSILON);
    const unit = cls === 'counter' ? '（每分钟增量）' : '';
    const low = sig4(band.low), high = sig4(band.high);
    return {
      bad: true, detector: 'profile', score: sig4(1 + (signal > band.high ? signal - band.high : band.low - signal) / width),
      expected: { low, high },
      message: `时段偏离${unit}：${this.#clock(at).hour} 点前后平时 ${low}—${high}，现值 ${sig4(signal)}`,
    };
  }

  /**
   * 收一个样本：先按学到的基线判定，再（允许时）把它学进去。
   * value 为 null 表示这一刻的值不可用（质量码不是 good、不是数），返回「不知道」且不学习。
   */
  observe(at: number, value: number | null, options: ObserveOptions): AnomalyVerdict {
    const b = this.baseline;
    if (!Number.isFinite(at) || (b.lastAt !== null && at < b.lastAt)) return { bad: null };
    if (value === null || !Number.isFinite(value)) return { bad: null };
    // 学习时长按样本自己的时间算：补传、回放的历史数据也能学满，不必等墙上时钟走完一天
    if (b.samples === 0 && b.lastAt === null) b.startedAt = at;
    const cls = classify(b, at), supported = cls === 'analog' || cls === 'counter';
    const basis = basisOf(b, cls);
    const signal = this.#signal(basis, at, value);
    const stats = this.#window(basis);
    const verdicts: AnomalyVerdict[] = [];
    if (supported) {
      if (options.detectors.includes('stuck')) verdicts.push(this.#stuck(at, value, cls, options));
      if (options.detectors.includes('spike')) verdicts.push(this.#spike(at, signal, stats, cls, options));
      if (options.detectors.includes('profile')) verdicts.push(this.#profile(at, signal, cls, options));
    }
    const verdict = verdicts.find((v) => v.bad === true) ?? (verdicts.some((v) => v.bad === false) ? { bad: false } : { bad: null });
    // 判为异常的这一个样本本身也不学：调用方的 learn 是按「之前」的状态算的，管不到触发的这一刻
    const learn = options.learn && verdict.bad !== true;
    /*
     * 在一个非停机值上冻住了大半个窗口之后，值终于动了：窗口里几乎全是那个冻住的值，
     * MAD 为 0，接下来的每个正常样本都会被当成突变。这种窗口已经不代表「近况」，清掉重攒。
     */
    const previous = b.lastValue;
    if (previous !== null && value !== previous && this.#same >= WINDOW / 2 && !b.rest.some(([r]) => r === previous)) { this.#head = 0; this.#size = 0; }
    this.#same = previous !== null && value === previous ? this.#same + 1 : 0;
    this.#advance(at, value, learn, basis, signal, signal !== null && stats.n >= MIN_WINDOW ? Math.abs(signal - stats.ref) : null);
    this.#push(at, value);
    return verdict;
  }

  #advance(at: number, value: number, learn: boolean, basis: 'value' | 'rate' | null, signal: number | null, deviation: number | null): void {
    const b = this.baseline;
    const changed = b.lastValue !== null && value !== b.lastValue;
    if (learn) {
      b.samples++;
      if (changed) {
        b.changes++;
        const step = Math.abs(value - b.lastValue!);
        if (step > 0 && (b.minStep === 0 || step < b.minStep)) b.minStep = step;
        if (value > b.lastValue!) b.ups++; else b.downs++;
        if (b.lastChangeAt !== null) {
          const held = at - b.lastChangeAt;
          const bucket = Math.min(GAP_BUCKETS - 1, Math.max(0, Math.floor(Math.log2(Math.max(1, held / 1000)))));
          b.gaps[bucket]!++;
          if (held > b.flat) b.flat = held;
          if (held >= REST_MS) this.#rest(b.lastValue!);
        }
      }
      if (b.distinct.length < 4 && !b.distinct.includes(value)) b.distinct.push(value);
      if (basis !== null && basis !== b.basis) { b.basis = basis; b.days = []; }
      const { day, hour } = this.#clock(at);
      let today = b.days.find((d) => d.d === day);
      if (!today) {
        today = { d: day, x: 0, h: new Array<[number, number] | null>(24).fill(null) };
        b.days.push(today);
        b.days.sort((p, q) => p.d - q.d);
        while (b.days.length && b.days[0]!.d < day - KEEP_DAYS) b.days.shift();
      }
      if (signal !== null && basis === b.basis) {
        const cell = today.h[hour];
        today.h[hour] = cell ? [Math.min(cell[0], signal), Math.max(cell[1], signal)] : [signal, signal];
      }
      if (deviation !== null && basis === b.basis && deviation > today.x) today.x = deviation;
    }
    if (b.lastValue === null || changed) b.lastChangeAt = at;
    b.lastValue = value;
    b.lastAt = at;
    this.dirty = true;
  }

  #rest(value: number): void {
    const rest = this.baseline.rest;
    const hit = rest.find((r) => r[0] === value);
    if (hit) { hit[1]++; return; }
    if (rest.length < MAX_REST) { rest.push([value, 1]); return; }
    let low = 0;
    for (let i = 1; i < rest.length; i++) if (rest[i]![1] < rest[low]![1]) low = i;
    rest[low] = [value, 1];
  }
}
