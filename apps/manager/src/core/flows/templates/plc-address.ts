import { TemplateError } from '../types.ts';
import { MAX_TEMPLATE_POINTS } from './limits.ts';
import { rawPointMappings, resolvePoints } from './service-mapping.ts';

export type PlcFamily = 'mc' | 'fins';
export type PlcValueType = 'INT' | 'UINT' | 'DINT' | 'UDINT' | 'REAL' | 'STR' | 'BIT';
export type McNumbering = 'hex' | 'octal';

/** One configured point resolved to 16-bit units of a protocol memory area. */
export interface PlcAddress {
  area: string;
  code: number;
  /** MC bit devices are read in word units: the request names the head bit, so bitDevice keeps that difference explicit. */
  bitDevice: boolean;
  unit: number;
  words: number;
  type: PlcValueType;
  bit?: number;
  length?: number;
  kind: 'number' | 'boolean' | 'string';
}

export interface PlcRead { alias: string; offset: number; type: PlcValueType; bit?: number; length?: number }
export interface PlcBlock { area: string; code: number; bitDevice: boolean; start: number; words: number; reads: PlcRead[] }
export interface PlcPlan { blocks: PlcBlock[]; points: ReturnType<typeof rawPointMappings>['points'] }

export const MAX_PLC_BLOCKS = 64;
const MERGE_GAP_WORDS = 32;
const MAX_WORDS: Record<PlcFamily, number> = { mc: 960, fins: 500 };

const WIDTH: Record<Exclude<PlcValueType, 'STR' | 'BIT'>, number> = { INT: 1, UINT: 1, DINT: 2, UDINT: 2, REAL: 2 };

function valueType(suffix: string | undefined, label: string): { type: PlcValueType; words: number; length?: number } {
  if (!suffix) return { type: 'INT', words: 1 };
  const text = /^STR(\d{1,3})$/.exec(suffix);
  if (text) {
    const length = Number(text[1]);
    if (length < 1 || length > 256) throw new TemplateError(`${label}文本长度应为 1–256 字节`);
    return { type: 'STR', words: Math.ceil(length / 2), length };
  }
  if (!(suffix in WIDTH)) throw new TemplateError(`${label}数据类型只支持 INT、UINT、DINT、UDINT、REAL 和 STRn`);
  const type = suffix as keyof typeof WIDTH;
  return { type, words: WIDTH[type] };
}

const kindOf = (type: PlcValueType): PlcAddress['kind'] => type === 'BIT' ? 'boolean' : type === 'STR' ? 'string' : 'number';

/** MELSEC binary device codes for the Q/L-compatible batch read (0401/0000), also served by iQ-R and iQ-F. */
const MC_DEVICES: Record<string, { code: number; bit: boolean; radix: 10 | 16 | 'xy' }> = {
  X: { code: 0x9c, bit: true, radix: 'xy' }, Y: { code: 0x9d, bit: true, radix: 'xy' },
  M: { code: 0x90, bit: true, radix: 10 }, L: { code: 0x92, bit: true, radix: 10 }, F: { code: 0x93, bit: true, radix: 10 },
  V: { code: 0x94, bit: true, radix: 10 }, B: { code: 0xa0, bit: true, radix: 16 }, SM: { code: 0x91, bit: true, radix: 10 },
  SB: { code: 0xa1, bit: true, radix: 16 }, TS: { code: 0xc1, bit: true, radix: 10 }, TC: { code: 0xc0, bit: true, radix: 10 },
  CS: { code: 0xc4, bit: true, radix: 10 }, CC: { code: 0xc3, bit: true, radix: 10 },
  D: { code: 0xa8, bit: false, radix: 10 }, W: { code: 0xb4, bit: false, radix: 16 }, R: { code: 0xaf, bit: false, radix: 10 },
  ZR: { code: 0xb0, bit: false, radix: 10 }, SD: { code: 0xa9, bit: false, radix: 10 }, SW: { code: 0xb5, bit: false, radix: 16 },
  TN: { code: 0xc2, bit: false, radix: 10 }, CN: { code: 0xc5, bit: false, radix: 10 }, Z: { code: 0xcc, bit: false, radix: 10 },
};
const MC_PATTERN = /^(ZR|SM|SD|SB|SW|TS|TC|TN|CS|CC|CN|X|Y|M|L|F|V|B|D|W|R|Z)([0-9A-F]+)(?:\.([0-9A-F]))?(?:,([A-Z]+\d*))?$/;

export function mcAddress(value: unknown, numbering: McNumbering = 'hex'): PlcAddress {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  const match = MC_PATTERN.exec(text);
  if (!match) throw new TemplateError('MC 地址请使用 D100、D100,REAL、D100.A、M10、X1F 等格式');
  const device = MC_DEVICES[match[1]!]!, digits = match[2]!;
  const radix = device.radix === 'xy' ? (numbering === 'octal' ? 8 : 16) : device.radix;
  const valid = radix === 8 ? /^[0-7]+$/ : radix === 10 ? /^\d+$/ : /^[0-9A-F]+$/;
  if (!valid.test(digits)) throw new TemplateError(`MC ${match[1]} 软元件编号应为${radix === 8 ? '八' : radix === 10 ? '十' : '十六'}进制`);
  const number = parseInt(digits, radix);
  if (!Number.isSafeInteger(number) || number > 0xffffff) throw new TemplateError('MC 软元件编号超出 3 字节范围');
  if (device.bit) {
    if (match[3] !== undefined || match[4] !== undefined) throw new TemplateError('位软元件直接返回布尔值，不能再指定位号或数据类型');
    return { area: match[1]!, code: device.code, bitDevice: true, unit: Math.floor(number / 16), words: 1, type: 'BIT', bit: number % 16, kind: 'boolean' };
  }
  if (match[3] !== undefined) {
    if (match[4] !== undefined) throw new TemplateError('字软元件的位地址不能再指定数据类型');
    return { area: match[1]!, code: device.code, bitDevice: false, unit: number, words: 1, type: 'BIT', bit: parseInt(match[3], 16), kind: 'boolean' };
  }
  const typed = valueType(match[4], 'MC 地址的');
  if (number + typed.words - 1 > 0xffffff) throw new TemplateError('MC 软元件编号超出 3 字节范围');
  return { area: match[1]!, code: device.code, bitDevice: false, unit: number, ...typed, kind: kindOf(typed.type) };
}

/** CS/CJ/CP/NJ/NX word-access memory area codes; bits are read as words and extracted, never through bit areas. */
const FINS_AREAS: Record<string, number> = { CIO: 0xb0, W: 0xb1, H: 0xb2, A: 0xb3, D: 0x82, T: 0x89, C: 0x89 };
const FINS_PATTERN = /^(CIO|W|H|A|D|T|C|E([0-9A-F]{1,2})_)(\d+)(?:\.(\d{1,2}))?(?:,([A-Z]+\d*))?$/;

export function finsAddress(value: unknown): PlcAddress {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  const match = FINS_PATTERN.exec(text);
  if (!match) throw new TemplateError('FINS 地址请使用 D100、D100,REAL、D100.05、CIO0.01、W10、E0_100 等格式');
  let area = match[1]!, code: number;
  if (match[2] !== undefined) {
    const bank = parseInt(match[2], 16);
    if (bank > 0x18 || (bank > 0x0c && bank < 0x10)) throw new TemplateError('EM 区组号应为 E0–EC 或 E10–E18');
    code = bank <= 0x0c ? 0xa0 + bank : 0x60 + bank - 0x10;
    area = `E${bank.toString(16).toUpperCase()}`;
  } else code = FINS_AREAS[area]!;
  let word = Number(match[3]);
  const limit = area === 'T' || area === 'C' ? 4095 : 32767;
  if (!Number.isSafeInteger(word) || word > limit) throw new TemplateError(`FINS ${area} 区字地址应为 0–${limit}`);
  if (area === 'C') word += 0x8000;
  if (match[4] !== undefined) {
    if (match[5] !== undefined) throw new TemplateError('FINS 位地址不能再指定数据类型');
    const bit = Number(match[4]);
    if (bit > 15) throw new TemplateError('FINS 位号应为 00–15');
    return { area, code, bitDevice: false, unit: word, words: 1, type: 'BIT', bit, kind: 'boolean' };
  }
  const typed = valueType(match[5], 'FINS 地址的');
  if (word - (area === 'C' ? 0x8000 : 0) + typed.words - 1 > limit) throw new TemplateError(`FINS ${area} 区地址加数据宽度超出范围`);
  return { area, code, bitDevice: false, unit: word, ...typed, kind: kindOf(typed.type) };
}

const rowLabel = (point: Record<string, unknown>, index: number) => `点位第 ${index + 1} 行（${String(point.property)}）`;

/** Group reads per area; nearby addresses share one request because reading PLC memory between them has no side effects. */
export function buildPlcPlan(family: PlcFamily, points: Record<string, unknown>[], serviceCode: unknown, numbering: McNumbering = 'hex'): PlcPlan {
  if (!points.length || points.length > MAX_TEMPLATE_POINTS) throw new TemplateError(`采集点位总数应为 1–${MAX_TEMPLATE_POINTS} 个`);
  points.forEach((point, index) => {
    try {
      const address = family === 'mc' ? mcAddress(point.source, numbering) : finsAddress(point.source);
      if ((point.dataType === 'boolean' || point.dataType === 'string') && (point.scale !== 1 || point.offset !== 0))
        throw new TemplateError('布尔和文本点位不支持数值倍率或偏移');
      if (address.kind === 'boolean' && point.dataType === 'number') throw new TemplateError('位地址返回布尔值，请选择布尔或文本类型');
      if (address.kind === 'string' && point.dataType !== 'string') throw new TemplateError('文本地址只能映射为文本类型');
      if (address.kind === 'number' && point.dataType === 'boolean') throw new TemplateError('数值地址不能直接映射为布尔值，请使用位地址');
    } catch (error) { throw new TemplateError(`${rowLabel(point, index)}：${(error as Error).message}`); }
  });
  const normalized = points.map(point => ({ ...point, source: String(point.source).trim().toUpperCase() }));
  const raw = rawPointMappings(resolvePoints(normalized, serviceCode));
  const reads = raw.reads.map(read => ({ alias: read.alias, address: family === 'mc' ? mcAddress(read.source, numbering) : finsAddress(read.source) }));
  const byArea = new Map<string, typeof reads>();
  for (const read of reads) {
    const key = `${read.address.code}:${read.address.bitDevice}`;
    byArea.set(key, [...(byArea.get(key) ?? []), read]);
  }
  const blocks: PlcBlock[] = [];
  for (const items of byArea.values()) {
    items.sort((a, b) => a.address.unit - b.address.unit);
    let current: PlcBlock | undefined;
    for (const { alias, address } of items) {
      const end = address.unit + address.words;
      if (!current || address.unit > current.start + current.words + MERGE_GAP_WORDS || Math.max(end, current.start + current.words) - current.start > MAX_WORDS[family]) {
        current = { area: address.area, code: address.code, bitDevice: address.bitDevice, start: address.unit, words: 0, reads: [] };
        blocks.push(current);
      }
      current.words = Math.max(current.words, end - current.start);
      current.reads.push({ alias, offset: address.unit - current.start, type: address.type,
        ...(address.bit === undefined ? {} : { bit: address.bit }), ...(address.length === undefined ? {} : { length: address.length }) });
    }
  }
  if (blocks.length > MAX_PLC_BLOCKS) throw new TemplateError(`点位分散为 ${blocks.length} 个读取块，超过 ${MAX_PLC_BLOCKS} 个；请集中地址或拆分为多个模板`);
  return { blocks, points: raw.points.map(point => ({ ...point, source: point.rawAlias })) };
}
