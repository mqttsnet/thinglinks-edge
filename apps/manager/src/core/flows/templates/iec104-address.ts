import { TemplateError } from '../types.ts';
import { MAX_TEMPLATE_POINTS } from './limits.ts';
import { rawPointMappings, resolvePoints } from './service-mapping.ts';

/** IOA → raw reads ([alias, dataType]); one object may feed a number and a boolean alias. */
export interface Iec104Plan { objects: Record<number, [string, 'number' | 'boolean'][]>; points: ReturnType<typeof rawPointMappings>['points'] }

/** Three-octet IOA as used by IEC 60870-5-104, written in decimal or 0x hexadecimal. */
export function informationObjectAddress(value: unknown): number {
  const text = typeof value === 'string' ? value.trim() : '';
  const ioa = /^[1-9]\d{0,7}$/.test(text) ? Number(text) : /^0x[0-9a-f]{1,6}$/i.test(text) ? parseInt(text.slice(2), 16) : NaN;
  if (!Number.isSafeInteger(ioa) || ioa < 1 || ioa > 0xffffff) throw new TemplateError('信息对象地址（IOA）应为 1–16777215 的十进制数，或 0x 开头的十六进制数');
  return ioa;
}

/** Two-octet common address of ASDU; 65535 is the broadcast address and never answers as a station. */
export function commonAddress(value: unknown): number {
  const ca = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof ca !== 'number' || !Number.isInteger(ca) || ca < 1 || ca > 65534) throw new TemplateError('公共地址（ASDU 地址）应为 1–65534');
  return ca;
}

const rowLabel = (point: Record<string, unknown>, index: number) => `点位第 ${index + 1} 行（${String(point.property)}）`;

export function buildIec104Plan(points: Record<string, unknown>[], serviceCode: unknown): Iec104Plan {
  if (!points.length || points.length > MAX_TEMPLATE_POINTS) throw new TemplateError(`采集点位总数应为 1–${MAX_TEMPLATE_POINTS} 个`);
  const normalized = points.map((point, index) => {
    try {
      const ioa = informationObjectAddress(point.source);
      if (point.dataType !== 'number' && point.dataType !== 'boolean') throw new TemplateError('IEC 104 点位只能映射为数值或布尔类型');
      if (point.dataType === 'boolean' && (point.scale !== 1 || point.offset !== 0)) throw new TemplateError('布尔点位不支持数值倍率或偏移');
      return { ...point, source: String(ioa) };
    } catch (error) { throw new TemplateError(`${rowLabel(point, index)}：${(error as Error).message}`); }
  });
  const raw = rawPointMappings(resolvePoints(normalized, serviceCode));
  const objects: Iec104Plan['objects'] = {};
  for (const read of raw.reads) (objects[Number(read.source)] ??= []).push([read.alias, read.dataType as 'number' | 'boolean']);
  return { objects, points: raw.points.map(point => ({ ...point, source: point.rawAlias })) };
}
