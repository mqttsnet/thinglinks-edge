import { parseRows, conversionNumber, MAX_POINT_IMPORT_TEXT_LENGTH } from '../shared/delimited-text.ts';
import { MODBUS_IMPORT_TYPES } from './point-import.ts';
import { effectiveService, servicePointKey, validServiceCode, MAX_TEMPLATE_SERVICES } from '../../service-identity.ts';
export interface SparsePointImport { points: Record<string, unknown>[]; issues: string[] }
const aliases: Record<string, string[]> = {
  source: ['source', '地址', '绝对地址', '协议地址', '寄存器地址'], property: ['property', '属性编码', '物模型属性编码'],
  dataType: ['datatype', '数据类型'], scale: ['scale', '倍率'], offset: ['offset', '偏移'],
  serviceCode: ['servicecode', '服务编码', '服务'], functionCode: ['functioncode', 'fc', '功能码'],
  unitId: ['unitid', '站号', '从站'], pollInterval: ['pollinterval', '周期', '采集周期', '采集周期秒'],
};
export function previewSparsePointImport(text: string, defaultService = '', max = 300): SparsePointImport {
  const result: SparsePointImport = { points: [], issues: [] };
  if (text.length > MAX_POINT_IMPORT_TEXT_LENGTH) return { ...result, issues: ['点表文本超过 256 Ki 字符，请拆分导入。'] };
  let records;
  try { records = parseRows(text.replace(/^\uFEFF/, '')); }
  catch (error) { return { ...result, issues: [error instanceof Error ? error.message : '点表文本无法解析。'] }; }
  const header = records.shift();
  const indices = new Map<string, number>();
  for (const [index, cell] of (header?.cells ?? []).entries()) {
    const key = Object.keys(aliases).find(candidate => aliases[candidate]!.includes(cell.trim().toLowerCase()));
    if (!key || indices.has(key)) return { ...result, issues: ['表头包含未知或重复列，请按示例填写。'] };
    indices.set(key, index);
  }
  if (!['source', 'property', 'dataType', 'scale', 'offset'].every(key => indices.has(key))) {
    return { ...result, issues: ['需要 source、property、dataType、scale、offset 列，可选 serviceCode、functionCode、unitId、pollInterval。'] };
  }
  if (!records.length || records.length > Math.min(max, 300)) return { ...result, issues: [`点表须包含 1–${Math.min(max, 300)} 个点位。`] };
  const identities = new Set<string>(), services = new Set<string>();
  for (const { cells, line } of records) {
    const fail = (message: string) => result.issues.push(`第 ${line} 行：${message}`);
    if (cells.length !== header!.cells.length) { fail('列数与表头不一致。'); continue; }
    const cell = (key: string) => (cells[indices.get(key) ?? -1] ?? '').trim();
    const source = cell('source'), property = cell('property'), dataType = cell('dataType').toLowerCase();
    const functionCode = cell('functionCode') || '3', bit = ['1', '2'].includes(functionCode);
    const serviceCode = cell('serviceCode'), service = effectiveService(serviceCode, defaultService);
    const scale = conversionNumber(cell('scale'), 1), offset = conversionNumber(cell('offset'), 0);
    if (!/^\d{1,5}$/.test(source) || Number(source) > 65535) { fail('地址需为 0–65535 的零基绝对地址。'); continue; }
    if (!['1', '2', '3', '4'].includes(functionCode)) { fail('功能码须为 1、2、3 或 4。'); continue; }
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(property) || ['__proto__', 'prototype', 'constructor'].includes(property)) { fail('属性编码格式无效。'); continue; }
    if (bit ? dataType !== 'boolean' : !(MODBUS_IMPORT_TYPES as readonly string[]).includes(dataType)) { fail(bit ? 'FC1 / FC2 的数据类型必须为 boolean。' : 'FC3 / FC4 需选择支持的寄存器数据类型。'); continue; }
    if (scale === null || offset === null || bit && (scale !== 1 || offset !== 0)) { fail(bit ? '布尔点位倍率固定为 1、偏移固定为 0。' : '倍率和偏移须为 -1e12 至 1e12 的有限数值。'); continue; }
    const width = bit || dataType.includes('16') ? 1 : 2;
    if (Number(source) + width > 65536) { fail('点位完整宽度越过地址 65535。'); continue; }
    if (service && !validServiceCode(service)) { fail('服务编码格式无效。'); continue; }
    const identity = servicePointKey(service, property);
    if (identities.has(identity)) { fail(`服务 ${service || '默认服务'} 中属性 ${property} 重复。`); continue; }
    const point: Record<string, unknown> = { source: String(Number(source)), property, dataType, scale, offset, functionCode, ...(indices.has('serviceCode') ? { serviceCode } : {}) };
    let valid = true;
    for (const [key, min, limit, integer] of [['unitId', 0, 255, true], ['pollInterval', .1, 86400, false]] as const) {
      const raw = cell(key);
      if (!raw) continue;
      const value = Number(raw);
      if (!Number.isFinite(value) || value < min || value > limit || integer && !Number.isInteger(value)) {
        fail(`${key === 'unitId' ? '站号' : '采集周期'}需为 ${min}–${limit} ${integer ? '的整数' : '秒'}，留空继承默认值。`); valid = false;
      } else point[key] = value;
    }
    if (!valid) continue;
    identities.add(identity); if (service) services.add(service); result.points.push(point);
  }
  if (services.size > MAX_TEMPLATE_SERVICES) result.issues.push(`点表最多使用 ${MAX_TEMPLATE_SERVICES} 个服务。`);
  return result;
}
export function updateModbusPoint(row: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> {
  const result = { ...row, [key]: value };
  if (['unitId', 'pollInterval'].includes(key) && (value === null || value === undefined || value === '')) delete result[key];
  if (key === 'functionCode') {
    if (value === '1' || value === '2') Object.assign(result, { dataType: 'boolean', scale: 1, offset: 0 });
    else if (result.dataType === 'boolean') result.dataType = 'uint16be';
  }
  return result;
}
