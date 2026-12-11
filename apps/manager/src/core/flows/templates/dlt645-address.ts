import { TemplateError } from '../types.ts';
import { MAX_TEMPLATE_POINTS } from './limits.ts';
import { rawPointMappings, resolvePoints } from './service-mapping.ts';

/** 2007 reads 4-byte identifiers with control 11H; 1997 reads 2-byte identifiers with control 01H. */
export type Dlt645Version = '2007' | '1997';
export const DLT645_VERSIONS: readonly Dlt645Version[] = ['2007', '1997'];

export function dlt645Version(value: unknown = '2007'): Dlt645Version {
  if (!DLT645_VERSIONS.includes(value as Dlt645Version)) throw new TemplateError('规约版本应为 2007 或 1997');
  return value as Dlt645Version;
}

/** BCD value layout: `bytes` low byte first, `decimals` implied, `signed` uses bit 7 of the highest byte. */
export interface Dlt645Format { bytes: number; decimals: number; signed: boolean }
/** `di` is written as in the standard's tables: DI3 DI2 DI1 DI0 for 2007 (00010000), DI1 DI0 for 1997 (9010). */
export interface Dlt645Item { di: string; format: Dlt645Format; label: string }
/** One data identifier read once per cycle; every alias of the same item receives its value. */
export interface Dlt645Request extends Dlt645Item { aliases: string[] }
export interface Dlt645Plan { requests: Dlt645Request[]; points: ReturnType<typeof rawPointMappings>['points'] }

/** Each read is one serial round trip through the serial server; keep a cycle within reach. */
export const MAX_DLT645_REQUESTS = 64;

const ENERGY = ['组合有功', '正向有功', '反向有功', '组合无功1', '组合无功2', '第一象限无功', '第二象限无功', '第三象限无功', '第四象限无功', '正向视在', '反向视在'];
const PHASE = ['总', 'A相', 'B相', 'C相'];
const POWER: Record<number, string> = { 3: '有功功率', 4: '无功功率', 5: '视在功率', 6: '功率因数' };
const format = (bytes: number, decimals: number, signed = false): Dlt645Format => ({ bytes, decimals, signed });

/** DL/T 645-2007 Appendix A formats for the items meters are most often read for. */
function known(di: string): { format: Dlt645Format; label: string } | undefined {
  const [d3, d2, d1, d0] = [0, 2, 4, 6].map(at => parseInt(di.slice(at, at + 2), 16)) as [number, number, number, number];
  if (d3 === 0x00 && d2 <= 0x0a && d1 <= 0x3f && d0 <= 0x0c) {
    // Combined active and combined reactive energy may be negative.
    return { format: format(4, 2, [0, 3, 4].includes(d2)),
      label: `${ENERGY[d2]}${d1 ? `费率${d1}` : '总'}电能${d0 ? `（上${d0}结算日）` : ''}` };
  }
  if (d3 === 0x02 && d0 === 0x00) {
    if (d2 === 0x01 && d1 >= 1 && d1 <= 3) return { format: format(2, 1), label: `${PHASE[d1]}电压` };
    if (d2 === 0x02 && d1 >= 1 && d1 <= 3) return { format: format(3, 3, true), label: `${PHASE[d1]}电流` };
    if (d2 >= 3 && d2 <= 5 && d1 <= 3) return { format: format(3, 4, true), label: `${PHASE[d1]}${POWER[d2]}` };
    if (d2 === 0x06 && d1 <= 3) return { format: format(2, 3, true), label: `${PHASE[d1]}${POWER[d2]}` };
  }
  if (di === '02800001') return { format: format(3, 3, true), label: '零线电流' };
  if (di === '02800002') return { format: format(2, 2), label: '电网频率' };
  return undefined;
}

const QUADRANT_1997: Record<number, string> = { 1: '正向无功', 2: '反向无功', 3: '一象限无功', 4: '四象限无功', 5: '二象限无功', 6: '三象限无功' };
const MONTH_1997: Record<number, string> = { 0: '', 1: '（上月）', 2: '（上上月）' };

/** DL/T 645-1997 Appendix formats: energy 9xxx and maximum demand Axxx by month, and the B6xx instantaneous values. */
function known1997(di: string): { format: Dlt645Format; label: string } | undefined {
  const [h1, l1, h0, l0] = [...di].map(digit => parseInt(digit, 16)) as [number, number, number, number];
  if ((h1 === 0x9 || h1 === 0xa) && [0, 1, 4, 5, 8, 9].includes(l1)) {
    // DI1 low nibble: bit 0 reactive, then current / last month / the month before.
    const kind = l1 % 2 ? QUADRANT_1997[h0] : { 1: '正向有功', 2: '反向有功' }[h0];
    if (!kind) return undefined;
    const rate = l0 ? `费率${l0}` : '总', month = MONTH_1997[l1 >> 2]!;
    return h1 === 0x9 ? { format: format(4, 2), label: `${kind}${rate}电能${month}` } : { format: format(3, 4), label: `${kind}${rate}最大需量${month}` };
  }
  if (h1 === 0xb && l1 === 0x6) {
    if (h0 === 1 && l0 >= 1 && l0 <= 3) return { format: format(2, 0), label: `${PHASE[l0]}电压` };
    if (h0 === 2 && l0 >= 1 && l0 <= 3) return { format: format(2, 2), label: `${PHASE[l0]}电流` };
    if (h0 === 3 && l0 <= 3) return { format: format(3, 4), label: `${PHASE[l0]}有功功率` };
    if (h0 === 4 && l0 <= 3) return { format: format(2, 2), label: `${PHASE[l0]}无功功率` };
    if (h0 === 5 && l0 <= 3) return { format: format(2, 3), label: `${PHASE[l0]}功率因数` };
  }
  return undefined;
}

/** `XXX.X` style from the standard; a leading `-` marks a sign bit. */
function explicitFormat(text: string): Dlt645Format {
  const match = /^(-?)(X+)(?:\.(X+))?$/i.exec(text);
  if (!match) throw new TemplateError('数据格式请写成 XXX.X 形式（X 为一位数字，可带小数点；有符号数前加 -）');
  const digits = match[2]!.length + (match[3]?.length ?? 0);
  if (digits % 2 !== 0) throw new TemplateError('数据格式的数字位数须为偶数（每字节两位 BCD）');
  if (digits > 12) throw new TemplateError('数据格式长度应为 1–6 字节');
  return format(digits / 2, match[3]?.length ?? 0, match[1] === '-');
}

/** 2007: `00010000`, `0201 0100` or `02800007/-XXX.X`; 1997: `9010`, `B611` or `B214/XXXXXX`. */
export function dlt645Item(source: unknown, version: Dlt645Version = '2007'): Dlt645Item {
  const [head = '', fmt] = String(source ?? '').split('/');
  const di = head.replace(/\s+/g, '').toUpperCase();
  if (dlt645Version(version) === '1997') {
    if (!/^[0-9A-F]{4}$/.test(di)) {
      throw new TemplateError(`DL/T 645-1997 的数据标识（DI）须为 4 位十六进制，按标准顺序 DI1 DI0 填写，如 9010${/^[0-9A-F]{8}$/.test(di) ? '；8 位标识属于 2007 版，请在设备连接中选择 2007 版' : ''}`);
    }
    // In 1997 an F digit selects every item of that group (a data block).
    if (di.includes('F')) throw new TemplateError('数据块（含 F 的标识）一次返回多个值，请逐项填写各自的数据标识');
  } else {
    if (!/^[0-9A-F]{8}$/.test(di)) {
      throw new TemplateError(`数据标识（DI）须为 8 位十六进制，按标准顺序 DI3 DI2 DI1 DI0 填写，如 00010000${/^[0-9A-F]{4}$/.test(di) ? '；4 位标识属于 DL/T 645-1997，请在设备连接中选择 1997 版' : ''}`);
    }
    if (/^(?:..)*FF/.test(di)) throw new TemplateError('数据块（含 FF 的标识）一次返回多个值，请逐项填写各自的数据标识');
  }
  const table = version === '1997' ? known1997(di) : known(di);
  if (fmt !== undefined) return { di, format: explicitFormat(fmt.trim()), label: table?.label ?? `DI ${di}` };
  if (!table) throw new TemplateError(`未内置数据标识 ${di} 的格式，请写成 DI/XXX.XX 并按电表规约注明格式`);
  return { di, ...table };
}

/**
 * Nameplate address: 1–12 decimal digits padded with leading zeros, or AAAAAAAAAAAA when one meter is alone on the line.
 * A 1997 meter whose address is shorter than 6 bytes stores AAH in the high bytes; that form (AAAA12345678) is kept as is.
 */
export function meterAddress(value: unknown, version: Dlt645Version = '2007'): string {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (/^A{12}$/.test(text)) return text;
  if (dlt645Version(version) === '1997' && /^(?:AA)+\d+$/.test(text)) {
    if (text.length !== 12) throw new TemplateError('补 AA 的表地址须正好 12 位，如 AAAA12345678');
    return text;
  }
  if (!/^\d{1,12}$/.test(text)) {
    throw new TemplateError(`表地址须为铭牌上的 1–12 位数字；总线上只有一块表时可填 AAAAAAAAAAAA${version === '1997' ? '；1997 版电表高位存 AA 时照写，如 AAAA12345678' : ''}`);
  }
  const address = text.padStart(12, '0');
  if (address === '999999999999') throw new TemplateError('表地址 999999999999 是广播地址，电表不会应答读取');
  return address;
}

const rowLabel = (point: Record<string, unknown>, index: number) => `点位第 ${index + 1} 行（${String(point.property)}）`;

export function buildDlt645Plan(points: Record<string, unknown>[], serviceCode: unknown, version: Dlt645Version = '2007'): Dlt645Plan {
  if (!points.length || points.length > MAX_TEMPLATE_POINTS) throw new TemplateError(`采集点位总数应为 1–${MAX_TEMPLATE_POINTS} 个`);
  const normalized = points.map((point, index) => {
    try {
      const item = dlt645Item(point.source, version);
      if (point.dataType !== 'number') throw new TemplateError('电能表数据项是数值，只能映射为数值类型');
      const [, fmt] = String(point.source).split('/');
      return { ...point, source: fmt === undefined ? item.di : `${item.di}/${fmt.trim().toUpperCase()}` };
    } catch (error) { throw new TemplateError(`${rowLabel(point, index)}：${(error as Error).message}`); }
  });
  const raw = rawPointMappings(resolvePoints(normalized, serviceCode));
  const requests = new Map<string, Dlt645Request>();
  for (const read of raw.reads) {
    let request = requests.get(read.source);
    if (!request) { request = { ...dlt645Item(read.source, version), aliases: [] }; requests.set(read.source, request); }
    request.aliases.push(read.alias);
  }
  if (requests.size > MAX_DLT645_REQUESTS) throw new TemplateError(`点位共 ${requests.size} 个数据标识，超过 ${MAX_DLT645_REQUESTS} 个；请拆分为多个模板`);
  return { requests: [...requests.values()], points: raw.points.map(point => ({ ...point, source: point.rawAlias })) };
}
