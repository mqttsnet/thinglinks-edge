import { parseRows, conversionNumber, MAX_POINT_IMPORT_TEXT_LENGTH } from '../shared/delimited-text.ts';
import { MODBUS_IMPORT_TYPES } from './point-import.ts';
import { effectiveService, servicePointKey, validServiceCode, MAX_TEMPLATE_SERVICES } from '../../service-identity.ts';
import { t } from '../../../../i18n/index.ts';
export interface SparsePointImport { points: Record<string, unknown>[]; issues: string[] }
// Header aliases match user-supplied CSV / Excel files; the Chinese names are parsing input, not UI text.
const aliases: Record<string, string[]> = {
  source: ['source', '地址', '绝对地址', '协议地址', '寄存器地址'], property: ['property', '属性编码', '物模型属性编码'],
  dataType: ['datatype', '数据类型'], scale: ['scale', '倍率'], offset: ['offset', '偏移'],
  serviceCode: ['servicecode', '服务编码', '服务'], functionCode: ['functioncode', 'fc', '功能码'],
  unitId: ['unitid', '站号', '从站'], pollInterval: ['pollinterval', '周期', '采集周期', '采集周期秒'],
};
export function previewSparsePointImport(text: string, defaultService = '', max = 300): SparsePointImport {
  const result: SparsePointImport = { points: [], issues: [] };
  if (text.length > MAX_POINT_IMPORT_TEXT_LENGTH) return { ...result, issues: [t('protocols.check.tooLongShort')] };
  let records;
  try { records = parseRows(text.replace(/^\uFEFF/, '')); }
  catch (error) { return { ...result, issues: [error instanceof Error ? error.message : t('protocols.check.textUnparsable')] }; }
  const header = records.shift();
  const indices = new Map<string, number>();
  for (const [index, cell] of (header?.cells ?? []).entries()) {
    const key = Object.keys(aliases).find(candidate => aliases[candidate]!.includes(cell.trim().toLowerCase()));
    if (!key || indices.has(key)) return { ...result, issues: [t('protocols.modbus.sparseCheck.headerUnknown')] };
    indices.set(key, index);
  }
  if (!['source', 'property', 'dataType', 'scale', 'offset'].every(key => indices.has(key))) {
    return { ...result, issues: [t('protocols.modbus.sparseCheck.headerRequired')] };
  }
  if (!records.length || records.length > Math.min(max, 300)) return { ...result, issues: [t('protocols.modbus.sparseCheck.countRange', { max: Math.min(max, 300) })] };
  const identities = new Set<string>(), services = new Set<string>();
  for (const { cells, line } of records) {
    const fail = (message: string) => result.issues.push(t('protocols.check.row', { line, message }));
    if (cells.length !== header!.cells.length) { fail(t('protocols.modbus.sparseCheck.columnCount')); continue; }
    const cell = (key: string) => (cells[indices.get(key) ?? -1] ?? '').trim();
    const source = cell('source'), property = cell('property'), dataType = cell('dataType').toLowerCase();
    const functionCode = cell('functionCode') || '3', bit = ['1', '2'].includes(functionCode);
    const serviceCode = cell('serviceCode'), service = effectiveService(serviceCode, defaultService);
    const scale = conversionNumber(cell('scale'), 1), offset = conversionNumber(cell('offset'), 0);
    if (!/^\d{1,5}$/.test(source) || Number(source) > 65535) { fail(t('protocols.modbus.sparseCheck.address')); continue; }
    if (!['1', '2', '3', '4'].includes(functionCode)) { fail(t('protocols.modbus.sparseCheck.functionCode')); continue; }
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(property) || ['__proto__', 'prototype', 'constructor'].includes(property)) { fail(t('protocols.modbus.sparseCheck.propertyFormat')); continue; }
    if (bit ? dataType !== 'boolean' : !(MODBUS_IMPORT_TYPES as readonly string[]).includes(dataType)) { fail(t(bit ? 'protocols.modbus.sparseCheck.bitType' : 'protocols.modbus.sparseCheck.registerType')); continue; }
    if (scale === null || offset === null || bit && (scale !== 1 || offset !== 0)) { fail(t(bit ? 'protocols.modbus.sparseCheck.bitConversion' : 'protocols.modbus.sparseCheck.conversion')); continue; }
    const width = bit || dataType.includes('16') ? 1 : 2;
    if (Number(source) + width > 65536) { fail(t('protocols.modbus.check.widthOverflow')); continue; }
    if (service && !validServiceCode(service)) { fail(t('protocols.modbus.sparseCheck.serviceInvalid')); continue; }
    const identity = servicePointKey(service, property);
    if (identities.has(identity)) { fail(t('protocols.modbus.sparseCheck.duplicate', { service: service || t('protocols.check.defaultService'), property })); continue; }
    const point: Record<string, unknown> = { source: String(Number(source)), property, dataType, scale, offset, functionCode, ...(indices.has('serviceCode') ? { serviceCode } : {}) };
    let valid = true;
    for (const [key, min, limit, integer] of [['unitId', 0, 255, true], ['pollInterval', .1, 86400, false]] as const) {
      const raw = cell(key);
      if (!raw) continue;
      const value = Number(raw);
      if (!Number.isFinite(value) || value < min || value > limit || integer && !Number.isInteger(value)) {
        fail(t(key === 'unitId' ? 'protocols.modbus.sparseCheck.unitIdRange' : 'protocols.modbus.sparseCheck.pollIntervalRange', { min, max: limit })); valid = false;
      } else point[key] = value;
    }
    if (!valid) continue;
    identities.add(identity); if (service) services.add(service); result.points.push(point);
  }
  if (services.size > MAX_TEMPLATE_SERVICES) result.issues.push(t('protocols.modbus.sparseCheck.serviceLimit', { max: MAX_TEMPLATE_SERVICES }));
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
