/**
 * 补传请求：管理台不可达期间，流程自己留存的采样。
 *
 * 每条采样带自己的采集时刻和观察者运行标识，不带观察序号 —— 它们只用来补历史，不参与在线判断。
 */
import { assertServices, type ServiceValues } from './presence-observers/envelope.ts';
import { assertObserverId } from './presence-observers/types.ts';

export const BUFFERED_LIMITS = {
  samples: 200,
  points: 1000,
  /** 早于这个时长的采样不再补：流程内存里不可能有这么旧的数据，多半是时钟错了。 */
  maxAgeMs: 7 * 86_400_000,
  /** 流程与 Manager 同机同钟，只容忍很小的超前。 */
  maxAheadMs: 60_000,
  /** 实时上报自带的采集时刻只允许落后这么多，再旧就按收到时刻记。 */
  liveMaxAgeMs: 30_000,
} as const;

export interface BufferedSample { observerId: string; runNonce: string; at: number; services: ServiceValues[] }

export function parseBufferedUplink(body: unknown): { nodeId: string; samples: BufferedSample[] } {
  const { nodeId, samples } = (body ?? {}) as { nodeId?: unknown; samples?: unknown };
  assertObserverId(nodeId);
  if (!Array.isArray(samples) || samples.length === 0) throw new Error('没有可补传的采样');
  if (samples.length > BUFFERED_LIMITS.samples) throw new Error(`单次补传上限 ${BUFFERED_LIMITS.samples} 条采样`);
  let points = 0;
  for (const sample of samples as Partial<BufferedSample>[]) {
    if (!sample || typeof sample !== 'object') throw new Error('补传采样格式无效');
    assertObserverId(sample.observerId); assertObserverId(sample.runNonce);
    if (!Number.isSafeInteger(sample.at)) throw new Error('补传采样缺少有效的采集时刻');
    points += assertServices(sample.services);
  }
  if (points > BUFFERED_LIMITS.points) throw new Error(`单次补传上限 ${BUFFERED_LIMITS.points} 个点位值`);
  return { nodeId, samples: samples as BufferedSample[] };
}

export function plausibleTime(at: number, now: number): boolean {
  return at <= now + BUFFERED_LIMITS.maxAheadMs && at >= now - BUFFERED_LIMITS.maxAgeMs;
}

/** 实时上报的采集时刻：可信就用，否则退回收到时刻。补传同一条数据时时刻一致，云端和本地历史才能认出是同一条。 */
export function liveEventTime(collectedAt: unknown, now: number): number {
  return Number.isSafeInteger(collectedAt) && (collectedAt as number) <= now + 1000 && (collectedAt as number) >= now - BUFFERED_LIMITS.liveMaxAgeMs
    ? collectedAt as number : now;
}
