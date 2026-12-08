import { MODBUS_MAX_REGISTER_RANGE } from './read-limits.ts';
import { tableRowLimit } from '../../components/table-pagination.ts';
import { parseRows, conversionNumber, MAX_POINT_IMPORT_TEXT_LENGTH, type TextRow } from '../shared/delimited-text.ts';
import { pointImportColumns, pointImportHeaderHelp } from '../shared/point-import-columns.ts';
import { effectiveService, servicePointKey, validServiceCode, MAX_TEMPLATE_SERVICES } from '../../service-identity.ts';
import { t } from '../../../../i18n/index.ts';
/** Mirrors the Modbus point schema in manager/core/flows/templates/builtin/common.ts. */
export const MODBUS_IMPORT_TYPES = [
  'uint16be', 'uint16le', 'int16be', 'int16le',
  'uint32be', 'uint32le', 'int32be', 'int32le',
  'float32be', 'float32le', 'float32swap',
] as const;

export type ModbusImportMode = 'relative' | 'absolute' | 'manual';
export interface ModbusImportPoint {
  source: string;
  property: string;
  dataType: string;
  scale: number;
  offset: number;
  serviceCode?: string;
}
export interface ModbusImportRow {
  line: number;
  enteredAddress: string;
  protocolAddress: number;
  words: number;
  point: ModbusImportPoint;
}
export interface ModbusImportPreview {
  mode: ModbusImportMode;
  rows: ModbusImportRow[];
  issues: string[];
  address: number | null;
  quantity: number | null;
  unusedRegisters: number;
}

export function previewModbusPointImport(
  text: string, mode: ModbusImportMode, values: Record<string, unknown>, schema: { max?: number } = {},
): ModbusImportPreview {
  const result: ModbusImportPreview = { mode, rows: [], issues: [], address: null, quantity: null, unusedRegisters: 0 };
  const issues = result.issues;
  if (!['relative', 'absolute', 'manual'].includes(mode)) { issues.push(t('protocols.modbus.check.chooseMode')); return result; }
  if (text.length > MAX_POINT_IMPORT_TEXT_LENGTH) { issues.push(t('protocols.check.tooLong')); return result; }
  if (!['HoldingRegister', 'InputRegister'].includes(String(values.registerType))) {
    issues.push(t('protocols.modbus.check.chooseRegister'));
  }
  let records: TextRow[];
  try { records = parseRows(text.replace(/^\uFEFF/, '')); }
  catch (error) { issues.push(error instanceof Error ? error.message : t('protocols.check.textUnparsable')); return result; }
  const header = records.shift();
  const indices = pointImportColumns(header?.cells);
  if (!header || !indices) {
    issues.push(pointImportHeaderHelp());
    return result;
  }
  if (records.length === 0) { issues.push(t('protocols.modbus.check.noRows')); return result; }
  const maxPoints = tableRowLimit(schema);
  if (records.length > maxPoints) { issues.push(t('protocols.modbus.check.tooMany', { count: records.length, max: maxPoints })); return result; }
  if (mode === 'relative') {
    const { address, quantity } = values;
    if (typeof address !== 'number' || !Number.isInteger(address) || address < 0 || address > 65535 ||
        typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > MODBUS_MAX_REGISTER_RANGE || address + quantity > 65536) {
      issues.push(t('protocols.modbus.check.relativeRange', { max: MODBUS_MAX_REGISTER_RANGE }));
    } else { result.address = address; result.quantity = quantity; }
  }
  const properties = new Set<string>(), services = new Set<string>();
  for (const { cells, line } of records) {
    const fail = (message: string) => issues.push(t('protocols.check.row', { line, message }));
    if (cells.length !== header.cells.length) { fail(t('protocols.modbus.check.columnCount')); continue; }
    const cell = (key: string) => (cells[indices.get(key)!] ?? '').trim();
    const source = cell('source'), property = cell('property'), rawType = cell('dataType'), scaleText = cell('scale'), offsetText = cell('offset');
    const serviceCode = cell('serviceCode'), service = effectiveService(serviceCode, values.serviceCode);
    if (service && !validServiceCode(service)) { fail(t('protocols.check.serviceInvalid')); continue; }
    if (service) services.add(service);
    let protocolAddress = Number(source);
    if (source.length > 256 || !/^\d+$/.test(source) || !Number.isSafeInteger(protocolAddress) || protocolAddress > 65535) {
      fail(t('protocols.modbus.check.addressInteger')); continue;
    }
    if (mode === 'manual') {
      const holding = values.registerType === 'HoldingRegister';
      const base = holding ? 40001 : 30001;
      if (!/^\d{5}$/.test(source) || protocolAddress < base || protocolAddress > base + 9998) {
        fail(t(holding ? 'protocols.modbus.check.manualHolding' : 'protocols.modbus.check.manualInput'));
        continue;
      }
      protocolAddress -= base;
    }
    if (mode === 'relative') protocolAddress += result.address ?? 0;
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(property) || ['__proto__', 'prototype', 'constructor'].includes(property)) {
      fail(t('protocols.modbus.check.propertyFormat')); continue;
    }
    const identity = servicePointKey(service, property);
    if (properties.has(identity)) { fail(t('protocols.check.duplicate', { service: service || t('protocols.check.defaultService'), property })); continue; }
    properties.add(identity);
    const dataType = rawType.toLowerCase();
    if (!(MODBUS_IMPORT_TYPES as readonly string[]).includes(dataType)) { fail(rawType ? t('protocols.modbus.check.typeUnsupported', { type: rawType }) : t('protocols.modbus.check.typeEmpty')); continue; }
    const scale = conversionNumber(scaleText, 1), offset = conversionNumber(offsetText, 0);
    if (scale === null) { fail(t('protocols.modbus.check.scaleInvalid')); continue; }
    if (offset === null) { fail(t('protocols.modbus.check.offsetInvalid')); continue; }
    const words = dataType.includes('16') ? 1 : 2;
    if (protocolAddress + words > 65536) { fail(t('protocols.modbus.check.widthOverflow')); continue; }
    if (mode === 'relative' && result.quantity !== null && Number(source) + words > result.quantity) {
      fail(t(words === 2 ? 'protocols.modbus.check.outOfRange32' : 'protocols.modbus.check.outOfRange')); continue;
    }
    result.rows.push({ line, enteredAddress: source, protocolAddress, words, point: { source, property, dataType, scale, offset, ...(indices.has('serviceCode') ? { serviceCode } : {}) } });
  }
  if (services.size > MAX_TEMPLATE_SERVICES) issues.push(t('protocols.check.serviceLimit', { count: services.size, max: MAX_TEMPLATE_SERVICES }));
  if (mode !== 'relative' && result.rows.length) {
    result.address = Math.min(...result.rows.map((row) => row.protocolAddress));
    result.quantity = Math.max(...result.rows.map((row) => row.protocolAddress + row.words)) - result.address;
    if (result.quantity > MODBUS_MAX_REGISTER_RANGE) issues.push(t('protocols.modbus.check.spanTooWide', { quantity: result.quantity, max: MODBUS_MAX_REGISTER_RANGE }));
  }
  if (result.address !== null && result.quantity !== null) {
    const occupied = new Set<number>();
    for (const row of result.rows) {
      row.point.source = String(row.protocolAddress - result.address);
      for (let word = 0; word < row.words; word++) occupied.add(row.protocolAddress + word);
    }
    result.unusedRegisters = Math.max(0, result.quantity - occupied.size);
  }
  return result;
}

export function applyModbusPointImport(values: Record<string, unknown>, preview: ModbusImportPreview): Record<string, unknown> {
  if (preview.issues.length || !preview.rows.length || preview.address === null || preview.quantity === null) {
    throw new Error(t('protocols.modbus.check.applyBlocked'));
  }
  return { ...values, address: preview.address, quantity: preview.quantity, points: preview.rows.map((row) => ({ ...row.point })) };
}
