/**
 * 失败计数与锁定 —— 登录、第二因子、敏感操作的口令复核共用。
 *
 * 计数键由调用方拼（来源 IP + 用户名、仅来源、仅用户名……），这里只管三件事：
 *
 * 1. **锁定期内再失败不顺延。** 顺延的话，一个每隔几分钟试一次的脚本
 *    就能让一条路永远解不开锁。
 * 2. **在途的尝试也算数。** 口令校验是异步的（scrypt 在线程池里跑），
 *    一批并发请求会在任何一次失败落账之前全部通过「锁了没有」的检查。
 *    所以开始校验前先预占：已失败次数加在途次数到了上限就不放行。
 * 3. **表满了照样计数。** 早先的做法是「表满且全在锁定中就不再新增」——
 *    攻击者先灌满表，之后的尝试就全都不计数了。现在先清过期的，
 *    再丢没锁的，最后丢最快解锁的那条，新的失败一定落账。
 *    被挤掉的是最接近自然解锁的记录，代价最小。
 */
export interface FailureLimit {
  /** 计数窗口内失败多少次锁定 */
  max: number;
  /** 锁定时长（毫秒） */
  lockMs: number;
}

interface Entry {
  count: number;
  /** 计数窗口到期时刻；到点后重新从 0 开始计 */
  resetAt: number;
  /** 锁定到期时刻；0 表示没锁 */
  lockedUntil: number;
  /** 已开始、尚未出结果的尝试数 */
  inflight: number;
}

/** 没到阈值时计数的有效期：超过这么久没再失败就重新计 */
export const FAILURE_WINDOW_MS = 15 * 60_000;
/**
 * 记录条数上限。键有一半来自请求（用户名随便填），
 * 不设上限就是「随便发请求就能把 Manager 内存吃穿」—— 边缘盒子常常只有 1~2G。
 */
export const FAILURE_CAPACITY = 4096;

export class FailureCounter {
  readonly #entries = new Map<string, Entry>();
  readonly #capacity: number;
  readonly #windowMs: number;

  constructor(options: { capacity?: number; windowMs?: number } = {}) {
    this.#capacity = options.capacity ?? FAILURE_CAPACITY;
    this.#windowMs = options.windowMs ?? FAILURE_WINDOW_MS;
  }

  get size(): number { return this.#entries.size; }

  /** 剩余锁定毫秒；0 表示没锁 */
  remaining(key: string, now: number): number {
    const entry = this.#entries.get(key);
    return entry ? Math.max(0, entry.lockedUntil - now) : 0;
  }

  /**
   * 预占一次尝试。锁定中，或「已失败 + 在途」已到上限时返回 false，调用方不该再去校验。
   * 返回 true 之后必须且只能调用一次 {@link end}。
   */
  begin(key: string, max: number, now: number): boolean {
    let entry = this.#entries.get(key);
    if (entry && entry.lockedUntil > now) return false;
    if (entry && entry.inflight === 0 && now >= entry.resetAt) { entry.count = 0; entry.resetAt = now + this.#windowMs; }
    if (!entry) {
      this.#makeRoom(now);
      entry = { count: 0, resetAt: now + this.#windowMs, lockedUntil: 0, inflight: 0 };
      this.#entries.set(key, entry);
    }
    if (entry.count + entry.inflight >= max) return false;
    entry.inflight += 1;
    return true;
  }

  /** 结束一次预占。`failed` 计一次失败；`passed` 与 `aborted`（没校验成，例如闸门满）不计 */
  end(key: string, outcome: 'failed' | 'passed' | 'aborted', limit: FailureLimit, now: number): void {
    const entry = this.#entries.get(key);
    if (!entry) return;
    entry.inflight = Math.max(0, entry.inflight - 1);
    if (outcome === 'failed') this.#count(entry, limit, now);
    else if (entry.count === 0 && entry.inflight === 0 && entry.lockedUntil <= now) this.#entries.delete(key);
  }

  /**
   * 直接记一次失败。给同步校验的路径用 —— 同步代码之间不会交错，不需要预占。
   */
  fail(key: string, limit: FailureLimit, now: number): void {
    let entry = this.#entries.get(key);
    if (!entry) {
      this.#makeRoom(now);
      entry = { count: 0, resetAt: now + this.#windowMs, lockedUntil: 0, inflight: 0 };
      this.#entries.set(key, entry);
    }
    this.#count(entry, limit, now);
  }

  /** 成功之后清掉计数。在途的其他尝试还要回来结算时保留空壳，免得它们的失败落空 */
  clear(key: string): void {
    const entry = this.#entries.get(key);
    if (!entry) return;
    if (entry.inflight > 0) { entry.count = 0; entry.lockedUntil = 0; return; }
    this.#entries.delete(key);
  }

  #count(entry: Entry, limit: FailureLimit, now: number): void {
    if (entry.lockedUntil > now) return;
    if (now >= entry.resetAt) { entry.count = 0; entry.resetAt = now + this.#windowMs; }
    entry.count += 1;
    if (entry.count >= limit.max) {
      entry.lockedUntil = now + limit.lockMs;
      // 锁一到期，计数一并清零：重新给满次数，而不是解锁后一次失败又锁上
      entry.resetAt = entry.lockedUntil;
    }
  }

  #makeRoom(now: number): void {
    for (const [key, entry] of this.#entries) {
      if (entry.inflight === 0 && entry.lockedUntil <= now && entry.resetAt <= now) this.#entries.delete(key);
    }
    if (this.#entries.size < this.#capacity) return;
    // 先丢没锁的
    for (const [key, entry] of this.#entries) {
      if (this.#entries.size < this.#capacity) return;
      if (entry.inflight === 0 && entry.lockedUntil <= now) this.#entries.delete(key);
    }
    // 还满：丢最快解锁的那几条
    while (this.#entries.size >= this.#capacity) {
      let victim: string | undefined;
      let soonest = Infinity;
      for (const [key, entry] of this.#entries) {
        if (entry.inflight === 0 && entry.lockedUntil < soonest) { soonest = entry.lockedUntil; victim = key; }
      }
      // 全是在途记录：在途数量受口令校验闸门约束，暂时超出上限也有界
      if (victim === undefined) return;
      this.#entries.delete(victim);
    }
  }
}
