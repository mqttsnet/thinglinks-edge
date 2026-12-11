import type { FullPolicy } from '../../spool/spool.ts';

export interface DataPolicyConfig {
  historyMaxRows: number;
  historyMinGapSec: number;
  spoolMaxBytes: number;
  spoolFullPolicy: FullPolicy;
  replayRatePerSec: number;
}

export interface SavedDataPolicy {
  revision: number;
  config: DataPolicyConfig;
  updatedAt: string;
  updatedBy: string;
}

export interface DataPolicySnapshot {
  revision: number;
  config: DataPolicyConfig;
  configSource: 'deployment' | 'saved';
  effective: DataPolicyConfig & { replayRunning: boolean };
  usage: { historyRows: number; spoolBytes: number; spoolPending: number; spoolUsagePercent: number };
  apply: { history: 'immediate'; spool: 'next-enqueue'; replay: 'next-round' };
  logs: { configurable: false; maxFileBytes: number; maxFiles: number };
  updatedAt: string;
  updatedBy: string;
}

export class DataPolicyError extends Error {
  readonly statusCode: 400 | 409;
  readonly code: string;
  constructor(message: string, code = 'invalid_data_policy', statusCode: 400 | 409 = 400) {
    super(message);
    this.name = 'DataPolicyError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const fields = ['historyMaxRows', 'historyMinGapSec', 'spoolMaxBytes', 'spoolFullPolicy', 'replayRatePerSec'];

export function parseDataPolicy(input: unknown): DataPolicyConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new DataPolicyError('请填写完整的数据策略');
  const b = input as Record<string, unknown>;
  if (Object.keys(b).some((k) => !fields.includes(k))) throw new DataPolicyError('包含不支持的数据策略字段');
  const integer = (key: string, label: string, min: number, max: number): number => {
    const v = b[key];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) {
      throw new DataPolicyError(`${label}须为 ${min} 至 ${max} 之间的整数`);
    }
    return v;
  };
  const policy = b['spoolFullPolicy'];
  if (policy !== 'drop-oldest' && policy !== 'drop-newest' && policy !== 'stop-accepting') {
    throw new DataPolicyError('请选择有效的缓存写满策略');
  }
  return {
    historyMaxRows: integer('historyMaxRows', '历史条数上限', 0, 100_000_000),
    historyMinGapSec: integer('historyMinGapSec', '恒定值记录间隔（秒）', 0, 86_400),
    spoolMaxBytes: integer('spoolMaxBytes', '缓存容量（字节）', 1024 * 1024, 1024 ** 4),
    spoolFullPolicy: policy,
    replayRatePerSec: integer('replayRatePerSec', '补传速率（批/秒）', 1, 1000),
  };
}
