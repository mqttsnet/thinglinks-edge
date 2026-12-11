import { TemplateError } from '../types.ts';
import { MAX_TEMPLATE_POINTS } from './limits.ts';
import { rawPointMappings, resolvePoints } from './service-mapping.ts';

/**
 * EtherNet/IP explicit messaging to Rockwell Logix controllers by tag name (CIP Read Tag 0x4C).
 * ControlLogix / CompactLogix are reached through Unconnected Send over the backplane slot;
 * Micro800 answers the Message Router directly without routing.
 */
export type EnipController = 'logix' | 'micro800';
export const ENIP_CONTROLLERS: readonly EnipController[] = ['logix', 'micro800'];

export function enipController(value: unknown = 'logix'): EnipController {
  if (!ENIP_CONTROLLERS.includes(value as EnipController)) throw new TemplateError('控制器类型应为 logix（ControlLogix / CompactLogix）或 micro800');
  return value as EnipController;
}

/** Each tag is one Read Tag inside a Multiple Service Packet; keep a cycle within a few packets. */
export const MAX_ENIP_TAGS = 200;

/** A tag reference: the symbolic tag, an optional bit of an integer, and the encoded request path. */
export interface EnipTag { tag: string; bit: number | null; path: string }
/** What a read hands to one point row: the whole value, or one bit of it, as the row's type. */
export interface EnipOutput { alias: string; bit: number | null; as: 'number' | 'boolean' | 'string' }
export interface EnipRead { tag: string; path: string; outputs: EnipOutput[] }
export interface EnipPlan { reads: EnipRead[]; points: ReturnType<typeof rawPointMappings>['points'] }

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROGRAM = /^Program:[A-Za-z_][A-Za-z0-9_]*$/i;
const SEGMENT = /^([^[\]]+)(?:\[([^\]]*)\])?$/;
const MAX_NAME = 40;
const MAX_INDEX = 0xffffffff;

function symbolic(name: string): number[] {
  const bytes = [...Buffer.from(name, 'ascii')];
  return [0x91, bytes.length, ...bytes, ...(bytes.length % 2 ? [0] : [])];
}

function element(index: number): number[] {
  if (index <= 0xff) return [0x28, index];
  if (index <= 0xffff) return [0x29, 0, index & 0xff, index >> 8];
  const b = Buffer.alloc(4); b.writeUInt32LE(index);
  return [0x2a, 0, ...b];
}

function indices(text: string): number[] {
  const parts = text.split(',').map(part => part.trim());
  if (parts.length > 3 || parts.some(part => !/^\d+$/.test(part) || Number(part) > MAX_INDEX)) {
    throw new TemplateError('数组下标应为 1–3 个非负整数，如 Data[5] 或 Grid[1,2]');
  }
  return parts.map(Number);
}

/**
 * Parse a Logix tag reference: `Tag`, `Tag.Member`, `Array[5]`, `Grid[1,2]`, `Program:Main.Tag`,
 * and a trailing number for one bit of an integer (`Status.3`). Logix member names never start with
 * a digit, so a numeric last segment is unambiguous.
 */
export function enipTag(source: unknown): EnipTag {
  const text = String(source ?? '').trim();
  if (!text) throw new TemplateError('标签名不能为空');
  const parts = text.split('.');
  let bit: number | null = null;
  if (parts.length > 1 && /^\d+$/.test(parts.at(-1)!)) {
    bit = Number(parts.pop());
    if (bit > 63) throw new TemplateError('位号应为 0–63，如 Status.3');
  }
  const path: number[] = [];
  parts.forEach((part, index) => {
    const match = SEGMENT.exec(part.trim());
    if (!match) throw new TemplateError(`标签名“${text}”无效：每一段须为字母或下划线开头的名称，可带 [下标]`);
    const [, name, index_] = match;
    if (PROGRAM.test(name!)) {
      if (index !== 0 || index_ !== undefined || parts.length < 2) throw new TemplateError('程序标签写成 Program:程序名.标签名，Program: 只能出现在开头且不能带下标');
    } else if (/^Program:/i.test(name!) || !NAME.test(name!)) {
      throw new TemplateError(`标签名“${text}”无效：每一段须为字母或下划线开头的名称（只含字母、数字、下划线），程序标签写成 Program:程序名.标签名`);
    }
    if (name!.length > MAX_NAME) throw new TemplateError(`标签名每一段最长 ${MAX_NAME} 个字符`);
    path.push(...symbolic(name!));
    if (index_ !== undefined) for (const i of indices(index_)) path.push(...element(i));
  });
  if (path.length > 200) throw new TemplateError('标签路径过长，请缩短标签名或层级');
  return { tag: parts.join('.').trim(), bit, path: Buffer.from(path).toString('hex') };
}

export function enipTagPath(tag: string): string {
  return enipTag(tag).path;
}

const rowLabel = (point: Record<string, unknown>, index: number) => `点位第 ${index + 1} 行（${String(point.property)}）`;

export function buildEnipPlan(points: Record<string, unknown>[], serviceCode: unknown): EnipPlan {
  if (!points.length || points.length > MAX_TEMPLATE_POINTS) throw new TemplateError(`采集点位总数应为 1–${MAX_TEMPLATE_POINTS} 个`);
  const normalized = points.map((point, index) => {
    try {
      const tag = enipTag(point.source);
      if (!['number', 'boolean', 'string'].includes(String(point.dataType))) throw new TemplateError('数据类型应为数值、布尔或字符串');
      if (tag.bit !== null && point.dataType === 'string') throw new TemplateError('读取某一位时只能映射为数值或布尔类型');
      return { ...point, source: tag.bit === null ? tag.tag : `${tag.tag}.${tag.bit}` };
    } catch (error) { throw new TemplateError(`${rowLabel(point, index)}：${(error as Error).message}`); }
  });
  const raw = rawPointMappings(resolvePoints(normalized, serviceCode));
  const reads = new Map<string, EnipRead>();
  for (const read of raw.reads) {
    const tag = enipTag(read.source);
    let entry = reads.get(tag.path);
    if (!entry) { entry = { tag: tag.tag, path: tag.path, outputs: [] }; reads.set(tag.path, entry); }
    entry.outputs.push({ alias: read.alias, bit: tag.bit, as: read.dataType as EnipOutput['as'] });
  }
  if (reads.size > MAX_ENIP_TAGS) throw new TemplateError(`点位共 ${reads.size} 个标签，超过 ${MAX_ENIP_TAGS} 个；请拆分为多个模板`);
  return { reads: [...reads.values()], points: raw.points.map(point => ({ ...point, source: point.rawAlias })) };
}
