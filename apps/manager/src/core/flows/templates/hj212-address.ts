import { TemplateError } from '../types.ts';
import { MAX_TEMPLATE_POINTS } from './limits.ts';
import { rawPointMappings, resolvePoints } from './service-mapping.ts';

/**
 * HJ 212-2017 (and HJ/T 212-2005) data transmission between a monitoring station's data acquisition
 * unit and the upper platform. Edge is the platform: the unit connects over TCP and uploads frames
 * `##` + 4-digit segment length + data segment + CRC16 (4 hex) + CR LF.
 */

/** Appendix A CRC: shift the register right by 8 before each byte, then the 0xA001 polynomial. */
export function hj212Crc(segment: string): string {
  let crc = 0xffff;
  for (const byte of Buffer.from(segment, 'latin1')) {
    crc = (crc >> 8) ^ byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function hj212Frame(segment: string): string {
  return `##${String(Buffer.byteLength(segment, 'latin1')).padStart(4, '0')}${segment}${hj212Crc(segment)}\r\n`;
}

/** A CP field such as `a34004-Rtd`, optionally limited to the frames of one command: `2061:a34004-Avg`. */
export interface Hj212Source { cn: string | null; field: string }
export interface Hj212Output { alias: string; as: 'number' | 'boolean' | 'string' }
export interface Hj212Read extends Hj212Source { outputs: Hj212Output[] }
export interface Hj212Plan { reads: Hj212Read[]; points: ReturnType<typeof rawPointMappings>['points'] }

/** Every field is looked up in each uploaded frame; keep the per-frame work small. */
export const MAX_HJ212_FIELDS = 200;
const FIELD = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function hj212Source(source: unknown): Hj212Source {
  const text = String(source ?? '').trim();
  if (!text) throw new TemplateError('数据字段不能为空');
  const colon = text.indexOf(':');
  const cn = colon < 0 ? null : text.slice(0, colon).trim(), field = (colon < 0 ? text : text.slice(colon + 1)).trim();
  if (cn !== null && !/^\d{4}$/.test(cn)) throw new TemplateError(`命令编码“${cn}”应为 4 位数字，如 2061:a34004-Avg 只取小时数据`);
  if (!FIELD.test(field)) {
    throw new TemplateError(`数据字段“${field}”无效：应为 CP 中等号前的字段名（字母、数字、下划线和连字符，最长 64 个字符），如 a34004-Rtd、w01018-Avg、SB1-RS`);
  }
  return { cn, field };
}

export function hj212Mn(value: unknown): string {
  const text = String(value ?? '').trim();
  if (text && !/^[A-Za-z0-9]{1,24}$/.test(text)) throw new TemplateError('MN（设备唯一标识）应为最多 24 位字母或数字');
  return text;
}

const rowLabel = (point: Record<string, unknown>, index: number) => `点位第 ${index + 1} 行（${String(point.property)}）`;

export function buildHj212Plan(points: Record<string, unknown>[], serviceCode: unknown): Hj212Plan {
  if (!points.length || points.length > MAX_TEMPLATE_POINTS) throw new TemplateError(`采集点位总数应为 1–${MAX_TEMPLATE_POINTS} 个`);
  const normalized = points.map((point, index) => {
    try {
      const source = hj212Source(point.source);
      if (!['number', 'boolean', 'string'].includes(String(point.dataType))) throw new TemplateError('数据类型应为数值、布尔或字符串');
      return { ...point, source: source.cn ? `${source.cn}:${source.field}` : source.field };
    } catch (error) { throw new TemplateError(`${rowLabel(point, index)}：${(error as Error).message}`); }
  });
  const raw = rawPointMappings(resolvePoints(normalized, serviceCode));
  const reads = new Map<string, Hj212Read>();
  for (const read of raw.reads) {
    let entry = reads.get(read.source);
    if (!entry) { entry = { ...hj212Source(read.source), outputs: [] }; reads.set(read.source, entry); }
    entry.outputs.push({ alias: read.alias, as: read.dataType as Hj212Output['as'] });
  }
  if (reads.size > MAX_HJ212_FIELDS) throw new TemplateError(`点位共 ${reads.size} 个数据字段，超过 ${MAX_HJ212_FIELDS} 个；请拆分为多个模板`);
  return { reads: [...reads.values()], points: raw.points.map(point => ({ ...point, source: point.rawAlias })) };
}
