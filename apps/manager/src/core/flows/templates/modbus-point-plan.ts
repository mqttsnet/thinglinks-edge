import { TemplateError } from '../types.ts';
import { binaryTypes } from './builtin/common.ts';
import { resolvePoints, type ResolvedPoint } from './service-mapping.ts';

export type ModbusReadFunction = 1 | 2 | 3 | 4;
export interface ModbusPoint extends ResolvedPoint {
  address: number;
  width: number;
  unitId: number;
  fc: ModbusReadFunction;
  intervalMs: number;
  dataType: string;
  scale: number;
  offset: number;
}
export interface ModbusPointBlock {
  index: number;
  address: number;
  quantity: number;
  pointIndexes: number[];
}
export interface ModbusPointGroup {
  id: string;
  index: number;
  unitId: number;
  fc: ModbusReadFunction;
  intervalMs: number;
  blocks: ModbusPointBlock[];
}
export interface ModbusPointPlan { points: ModbusPoint[]; groups: ModbusPointGroup[] }
export interface ModbusPointDefaults { unitId: number; interval: number; serviceCode?: unknown }

function station(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > 255) throw new TemplateError('Unit ID 须为 0–255 的整数');
  return value as number;
}
function period(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.1 || value > 86400) throw new TemplateError('采集周期须为 0.1–86400 秒');
  return Math.round(value * 1000);
}

/** Pure bounded plan: only adjacent/overlapping configured addresses are combined. */
export function buildModbusPointPlan(raw: Record<string, unknown>[], defaults: ModbusPointDefaults): ModbusPointPlan {
  station(defaults.unitId); period(defaults.interval);
  const points = resolvePoints(raw, defaults.serviceCode).map((point, index): ModbusPoint => {
    try {
      const address = Number(point.source);
      if (!/^\d+$/.test(point.source) || !Number.isSafeInteger(address) || address > 65535) throw new TemplateError('绝对协议地址须为 0–65535 的整数');
      const functionCode = point.functionCode === undefined ? '3' : point.functionCode;
      if (typeof functionCode !== 'string' || !['1', '2', '3', '4'].includes(functionCode)) throw new TemplateError('只允许 FC1/FC2/FC3/FC4 读取');
      const fc = Number(functionCode) as ModbusReadFunction, dataType = String(point.dataType);
      if (fc <= 2 && dataType !== 'boolean') throw new TemplateError('线圈与离散输入须选择布尔类型');
      if (fc >= 3 && !binaryTypes.includes(dataType)) throw new TemplateError('寄存器须选择受支持的 16/32 位数值类型');
      const width = fc <= 2 || dataType.includes('16') ? 1 : 2;
      if (address + width > 65536) throw new TemplateError(`地址 ${address}–${address + width - 1} 超出 0–65535`);
      const scale = point.scale === undefined ? 1 : point.scale, offset = point.offset === undefined ? 0 : point.offset;
      if (typeof scale !== 'number' || !Number.isFinite(scale) || Math.abs(scale) > 1e12
        || typeof offset !== 'number' || !Number.isFinite(offset) || Math.abs(offset) > 1e12) throw new TemplateError('倍率和偏移须为范围内的有限数值');
      if (fc <= 2 && (scale !== 1 || offset !== 0)) throw new TemplateError('布尔点位倍率须为 1，偏移须为 0');
      return { ...point, address, width, dataType, scale, offset, fc,
        unitId: station(point.unitId === undefined ? defaults.unitId : point.unitId),
        intervalMs: period(point.pollInterval === undefined ? defaults.interval : point.pollInterval) };
    } catch (error) {
      throw new TemplateError(`点位第 ${index + 1} 行（${point.property}）：${(error as Error).message}`);
    }
  });
  const groups: ModbusPointGroup[] = [], byKey = new Map<string, ModbusPointGroup>();
  points.forEach((point, index) => {
    const id = JSON.stringify([point.unitId, point.fc, point.intervalMs]);
    let group = byKey.get(id);
    if (!group) {
      group = { id, index: groups.length, unitId: point.unitId, fc: point.fc, intervalMs: point.intervalMs, blocks: [] };
      groups.push(group); byKey.set(id, group);
    }
    group.blocks.push({ index: 0, address: point.address, quantity: point.width, pointIndexes: [index] });
  });
  for (const group of groups) {
    const ranges = group.blocks.sort((a, b) => a.address - b.address || a.pointIndexes[0]! - b.pointIndexes[0]!);
    const blocks: ModbusPointBlock[] = [], limit = group.fc <= 2 ? 2000 : 125;
    for (const range of ranges) {
      const previous = blocks.at(-1);
      const end = Math.max(previous ? previous.address + previous.quantity : 0, range.address + range.quantity);
      if (previous && range.address <= previous.address + previous.quantity && end - previous.address <= limit) {
        previous.quantity = end - previous.address;
        previous.pointIndexes.push(...range.pointIndexes);
      } else blocks.push({ ...range, index: blocks.length });
    }
    group.blocks = blocks;
  }
  return { points, groups };
}
