/**
 * 试读结果的合理性提示。只给提示，不替用户改配置：
 * - 字节序：Modbus 有原始寄存器，换成其他受支持的字节序重新解码；当前解码离谱（NaN、极大、极小）而另一种落在常见量程时提示。
 *   16 位值只能看低字节是否为 0，给「可能」级别的弱提示。
 * - 倍率：同一设备、服务、属性已有现场采集值时，比较试读换算值与现场值，比值接近 10 的整数次幂时提示。
 * 置信度：none 没读到或换算失败；low 有强提示；high 与现场值一致；其余 medium（读到了，但没有参照）。
 */
export type PointHint =
  | { kind: 'byte-order'; strength: 'strong' | 'weak'; suggestions: string[] }
  | { kind: 'scale'; factor: number }
  | { kind: 'agrees' };
export type Confidence = 'high' | 'medium' | 'low' | 'none';

function bytesOf(words: number[]): Uint8Array {
  const bytes = new Uint8Array(words.length * 2);
  words.forEach((word, index) => { bytes[index * 2] = (word >> 8) & 0xff; bytes[index * 2 + 1] = word & 0xff; });
  return bytes;
}

/** 与 Manager modbus-point-transform 的解码一致 */
export function decodeRegisters(dataType: string, words: number[]): number | null {
  const width = dataType.includes('16') ? 1 : 2;
  if (!/^(u?int(16|32)(be|le)|float32(be|le|swap))$/.test(dataType) || words.length !== width || words.some(word => !Number.isInteger(word) || word < 0 || word > 0xffff)) return null;
  const raw = bytesOf(words);
  const bytes = dataType === 'float32swap' ? Uint8Array.from([raw[2]!, raw[3]!, raw[0]!, raw[1]!]) : raw;
  const view = new DataView(bytes.buffer), little = dataType.endsWith('le');
  switch (dataType.replace(/(be|le|swap)$/, '')) {
    case 'uint16': return view.getUint16(0, little);
    case 'int16': return view.getInt16(0, little);
    case 'uint32': return view.getUint32(0, little);
    case 'int32': return view.getInt32(0, little);
    default: return view.getFloat32(0, little);
  }
}

const ALTERNATIVES: Record<string, string[]> = {
  uint16be: ['uint16le'], uint16le: ['uint16be'], int16be: ['int16le'], int16le: ['int16be'],
  uint32be: ['uint32le'], uint32le: ['uint32be'], int32be: ['int32le'], int32le: ['int32be'],
  float32be: ['float32le', 'float32swap'], float32le: ['float32be', 'float32swap'], float32swap: ['float32be', 'float32le'],
};

/** 2 常见量程，1 尚可，0 离谱 */
function score(dataType: string, value: number | null): number {
  if (value === null || !Number.isFinite(value)) return 0;
  const size = Math.abs(value);
  if (dataType.startsWith('float')) return value === 0 || (size >= 0.1 && size <= 1e5) ? 2 : size >= 1e-3 && size <= 1e7 ? 1 : 0;
  return size >= 2 ** 24 ? 0 : size < 1e5 ? 2 : 1;
}

export function byteOrderHint(dataType: string, words: number[]): PointHint | null {
  const alternatives = ALTERNATIVES[dataType];
  const current = decodeRegisters(dataType, words);
  if (!alternatives || current === null) return null;
  if (dataType.includes('16')) {
    const unsigned = decodeRegisters(dataType.replace(/^int/, 'uint'), words)!;
    return (unsigned & 0xff) === 0 && unsigned !== 0 ? { kind: 'byte-order', strength: 'weak', suggestions: alternatives } : null;
  }
  if (score(dataType, current) > 0) return null;
  const scored = alternatives.map(type => ({ type, score: score(type, decodeRegisters(type, words)) }));
  const best = Math.max(...scored.map(item => item.score));
  return best > 0 ? { kind: 'byte-order', strength: 'strong', suggestions: scored.filter(item => item.score === best).map(item => item.type) } : null;
}

const FACTORS = [1000, 100, 10, 0.1, 0.01, 0.001];
export function scaleCheck(value: unknown, reference: unknown): PointHint | null {
  if (typeof value === 'boolean' || typeof value === 'string') return value === reference ? { kind: 'agrees' } : null;
  if (typeof value !== 'number' || typeof reference !== 'number' || !Number.isFinite(value) || !Number.isFinite(reference) || value === 0 || reference === 0) return null;
  const ratio = value / reference;
  if (ratio <= 0) return null;
  if (Math.abs(ratio - 1) <= 0.05) return { kind: 'agrees' };
  const factor = FACTORS.find(candidate => Math.abs(ratio / candidate - 1) <= 0.05);
  return factor === undefined ? null : { kind: 'scale', factor };
}

/** Modbus 点位在本次读取块里的原始寄存器；线圈和离散输入没有字节序 */
export function registerWords(point: { source: unknown; dataType: unknown; unitId?: unknown; functionCode?: unknown },
  blocks: { unitId: number; functionCode: number | string; address: number; values: (number | boolean)[] }[]): number[] | null {
  const dataType = String(point.dataType), address = Number(point.source);
  if (!/^(u?int|float)/.test(dataType) || !Number.isInteger(address)) return null;
  const width = dataType.includes('16') ? 1 : 2;
  const block = blocks.find(item => item.unitId === Number(point.unitId) && String(item.functionCode) === String(point.functionCode)
    && item.address <= address && address + width <= item.address + item.values.length);
  if (!block) return null;
  const words = block.values.slice(address - block.address, address - block.address + width);
  return words.every(word => typeof word === 'number') ? words as number[] : null;
}

export function checkPoint(row: { quality: string; error?: string | undefined; value?: unknown; reference?: unknown; dataType?: string; words?: number[] | null }): { confidence: Confidence; hints: PointHint[] } {
  if (row.quality !== 'good' || row.error) return { confidence: 'none', hints: [] };
  const hints: PointHint[] = [];
  if (row.dataType && row.words) { const hint = byteOrderHint(row.dataType, row.words); if (hint) hints.push(hint); }
  if (row.reference !== undefined && row.reference !== null) { const hint = scaleCheck(row.value, row.reference); if (hint) hints.push(hint); }
  const strong = hints.some(hint => hint.kind === 'scale' || (hint.kind === 'byte-order' && hint.strength === 'strong'));
  return { confidence: strong ? 'low' : hints.some(hint => hint.kind === 'agrees') ? 'high' : 'medium', hints };
}
