import { MODBUS_MAX_REGISTER_RANGE } from './read-limits.ts';
import type { ModbusReadConnection } from '../../../../api/types.ts';
import { effectiveService } from '../../service-identity.ts';
import { t, type Key } from '../../../../i18n/index.ts';

export function modbusReadConnection(values: Record<string, unknown>): { connection?: ModbusReadConnection; issues: string[] } {
  const issues: string[] = [];
  const host = typeof values.host === 'string' ? values.host.trim() : '';
  if (!host) issues.push(t('protocols.modbus.model.hostRequired'));
  function integer(key: string, message: Key, fallback: number, min: number, max: number): number {
    const value = values[key] === undefined ? fallback : values[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      issues.push(t(message, { min, max })); return fallback;
    }
    return value;
  }
  const framing = values.framing ?? 'tcp';
  if (framing !== 'tcp' && framing !== 'rtu-over-tcp') issues.push(t('protocols.modbus.model.chooseFraming'));
  const rtu = framing === 'rtu-over-tcp';
  const registerType = values.registerType ?? 'HoldingRegister';
  if (!['HoldingRegister', 'InputRegister'].includes(String(registerType))) issues.push(t('protocols.modbus.model.chooseFc'));
  const connection: ModbusReadConnection = {
    host, port: integer('port', 'protocols.modbus.model.portRange', 502, 1, 65535), ...(rtu ? { framing } : {}),
    unitId: integer('unitId', 'protocols.modbus.model.unitIdRange', 1, rtu ? 1 : 0, rtu ? 247 : 255),
    registerType: registerType as ModbusReadConnection['registerType'],
    address: integer('address', 'protocols.modbus.model.addressRange', 0, 0, 65535), quantity: integer('quantity', 'protocols.modbus.model.quantityRange', 2, 1, MODBUS_MAX_REGISTER_RANGE),
    clientTimeout: integer('clientTimeout', 'protocols.modbus.model.clientTimeoutRange', 2000, 100, 60000),
    reconnectTimeout: integer('reconnectTimeout', 'protocols.modbus.model.reconnectTimeoutRange', 5000, 100, 60000),
  };
  if (connection.address + connection.quantity > 65536) issues.push(t('protocols.modbus.model.rangeOverflow'));
  return issues.length ? { issues } : { connection, issues };
}

export function sameReadConnection(first: Record<string, unknown>, second: Record<string, unknown>): boolean {
  const a = modbusReadConnection(first).connection, b = modbusReadConnection(second).connection;
  return Boolean(a && b && JSON.stringify(a) === JSON.stringify(b));
}

export interface RegisterPointPreview { property: string; serviceCode?: string; raw?: number; value?: number; error?: string }
const readers: Record<string, (view: DataView, offset: number) => number> = {
  uint16be: (view, offset) => view.getUint16(offset), uint16le: (view, offset) => view.getUint16(offset, true),
  int16be: (view, offset) => view.getInt16(offset), int16le: (view, offset) => view.getInt16(offset, true),
  uint32be: (view, offset) => view.getUint32(offset), uint32le: (view, offset) => view.getUint32(offset, true),
  int32be: (view, offset) => view.getInt32(offset), int32le: (view, offset) => view.getInt32(offset, true),
  float32be: (view, offset) => view.getFloat32(offset), float32le: (view, offset) => view.getFloat32(offset, true),
};

function float32Decimal(value: number): number {
  for (let digits = 1; digits <= 9; digits++) { const text = Number(value.toPrecision(digits)); if (Math.fround(text) === value) return text; }
  return value;
}

/** Local sample calculation, using the same 16-bit word layout as the generated flow. */
export function previewRegisterPoints(registers: number[], points: unknown, defaultService?: string): RegisterPointPreview[] {
  if (!Array.isArray(points)) return [];
  const valid = registers.length <= MODBUS_MAX_REGISTER_RANGE && registers.every(word => Number.isInteger(word) && word >= 0 && word <= 65535);
  const bytes = new Uint8Array((valid ? registers.length : 0) * 2), view = new DataView(bytes.buffer);
  if (valid) registers.forEach((word, i) => view.setUint16(i * 2, word));
  return points.map((candidate: unknown, index: number) => {
    const point = candidate && typeof candidate === 'object' ? candidate as Record<string, unknown> : {};
    const property = typeof point.property === 'string' && point.property ? point.property : t('protocols.common.point', { index: index + 1 });
    const serviceCode = effectiveService(point.serviceCode, defaultService);
    const identity = { property, ...(serviceCode ? { serviceCode } : {}) };
    try {
      if (!valid) throw new Error(t('protocols.modbus.model.invalidRegisters'));
      const kind = String(point.dataType), source = String(point.source), offset = Number(source) * 2;
      const reader = Object.hasOwn(readers, kind) ? readers[kind] : undefined;
      if (!reader && kind !== 'float32swap') throw new Error(t('protocols.modbus.model.chooseType'));
      const length = kind.includes('16') ? 2 : 4;
      if (!/^\d+$/.test(source) || !Number.isSafeInteger(offset) || offset < 0 || offset + length > bytes.length) throw new Error(t('protocols.modbus.model.pointOutOfRange'));
      const read = kind === 'float32swap'
        ? new DataView(Uint8Array.from([bytes[offset + 2]!, bytes[offset + 3]!, bytes[offset]!, bytes[offset + 1]!]).buffer).getFloat32(0)
        : reader!(view, offset);
      // The deployed flow reports the shortest decimal with the same float32 (23.45, not 23.450000762939453).
      const raw = kind.startsWith('float32') ? float32Decimal(read) : read;
      const scale = point.scale === undefined ? 1 : point.scale, shift = point.offset === undefined ? 0 : point.offset;
      if (typeof scale !== 'number' || !Number.isFinite(scale) || Math.abs(scale) > 1e12
        || typeof shift !== 'number' || !Number.isFinite(shift) || Math.abs(shift) > 1e12) throw new Error(t('protocols.modbus.model.invalidConversion'));
      const scaled = raw * scale + shift;
      // Same 15-significant-digit tidy as the deployed flow, so previews match uploaded values.
      const value = Number.isFinite(scaled) && !Number.isInteger(scaled) && (scale !== 1 || shift !== 0) ? Number(scaled.toPrecision(15)) : scaled;
      if (![raw, value].every(number => Number.isFinite(number) && (!Number.isInteger(number) || Number.isSafeInteger(number)))) throw new Error(t('protocols.modbus.model.valueUnsafe'));
      return { ...identity, raw, value };
    } catch (error) { return { ...identity, error: error instanceof Error ? error.message : t('protocols.sample.conversionFailed') }; }
  });
}
