import { controlledOpcuaRecipe } from '../../flows/templates/builtin/opcua-controlled.ts';
import { host } from '../../flows/templates/builtin/common.ts';
import { normalizeOpcuaNodeId, opcuaEndpoint, s7ScalarAddress, validateS7Points } from '../../flows/templates/industrial-address.ts';
import { validateParameters } from '../../flows/templates/parameters.ts';
import { float32Decimal } from '../../flows/templates/float32.ts';
import { DiagnosticError, type OpcuaDiagnosticConnection, type S7DiagnosticConnection, type SampleDiagnosticPoint, type DiagnosticSampleValue } from './types.ts';
import { opcuaStatusError } from './point-status.ts';

/** 单次试读的点数上限；整张点表由控制台按预算分批读取 */
export const SAMPLE_POINT_LIMIT = 50;

function integer(value: unknown, min: number, max: number, fallback: number): number {
  const result = value === undefined ? fallback : value;
  if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < min || result > max) throw new Error('参数不在允许的整数范围内');
  return result;
}
const securityKeys = ['securityPolicy', 'securityMode', 'applicationUri', 'certificateFile', 'privateKeyFile', 'trustedCertificates', 'revocationList'];
const opcTypes = ['Double', 'Float', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Boolean', 'String'];
function samplePoints(protocol: 's7' | 'opcua', input: unknown): SampleDiagnosticPoint[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > SAMPLE_POINT_LIMIT) throw new Error(`单次试读须选择 1–${SAMPLE_POINT_LIMIT} 个点位`);
  const seen = new Set<string>();
  return input.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(key => !['source', 'dataType'].includes(key))) throw new Error('样本点位格式无效');
    const source = protocol === 'opcua' ? normalizeOpcuaNodeId(row.source) : String(row.source);
    const dataType = String(row.dataType);
    if (protocol === 's7') {
      if (s7ScalarAddress(source).width > 4096) throw new Error('S7 单个试读样本最多读取 4096 字节，请缩小文本范围');
      if (!['number', 'boolean', 'string'].includes(dataType)) throw new Error('S7 映射类型无效');
      validateS7Points([{ source, dataType, property: 'sample', scale: 1, offset: 0 }]);
    }
    else if (!opcTypes.includes(dataType)) throw new Error('OPC UA 样本类型不受支持');
    if (seen.has(source)) throw new Error('试读样本地址不能重复');
    seen.add(source); return { source, dataType };
  });
}
export function validateSampleConnection(protocol: 's7', input: unknown): S7DiagnosticConnection;
export function validateSampleConnection(protocol: 'opcua', input: unknown): OpcuaDiagnosticConnection;
export function validateSampleConnection(protocol: 's7' | 'opcua', input: unknown): S7DiagnosticConnection | OpcuaDiagnosticConnection;
export function validateSampleConnection(protocol: 's7' | 'opcua', input: unknown): S7DiagnosticConnection | OpcuaDiagnosticConnection {
  try {
    const keys = protocol === 's7' ? ['host', 'port', 'rack', 'slot', 'timeoutMs', 'points'] : ['endpoint', 'driver', 'timeoutMs', 'points', ...securityKeys];
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key))) throw new Error('试读仅接受连接参数与样本点位，不接受账号、密码或私钥内容');
    const body = input as Record<string, unknown>, points = samplePoints(protocol, body.points);
    if (protocol === 's7') return { host: host(body.host), port: integer(body.port, 1, 65535, 102), rack: integer(body.rack, 0, 7, 0), slot: integer(body.slot, 0, 31, 1), timeoutMs: integer(body.timeoutMs, 100, 60000, 3000), points };
    const driver = body.driver ?? 'compat';
    if (!['compat', 'tier0'].includes(String(driver))) throw new Error('OPC UA 驱动无效');
    const security = validateParameters(controlledOpcuaRecipe.parameters.filter(field => securityKeys.includes(field.key)), Object.fromEntries(securityKeys.filter(key => body[key] !== undefined).map(key => [key, body[key]])));
    if (driver === 'compat' && (security.securityPolicy !== 'None' || security.securityMode !== 'None' || security.certificateFile || security.privateKeyFile || security.trustedCertificates || security.revocationList)) throw new Error('兼容驱动仅支持明确选择的匿名 None 模式；安全连接请选择安全驱动，不会自动降级');
    const result = { endpoint: opcuaEndpoint(body.endpoint), driver, timeoutMs: integer(body.timeoutMs, 100, 10000, 8000), ...security, points } as OpcuaDiagnosticConnection;
    // Reuse the production secure template's path, URI, policy and trust validation without cloud identity.
    controlledOpcuaRecipe.build({ ...result, interval: 60, nodeId: 'diagnostic', serviceCode: 'diagnostic', points: points.map((point, index) => ({ ...point, property: `sample_${index}`, scale: 1, offset: 0 })) });
    return result;
  } catch (error) {
    throw new DiagnosticError('INVALID_CONNECTION', error instanceof Error ? error.message : '试读参数无效');
  }
}
export function sampleValueValid(value: unknown, dataType: string): value is string | number | boolean {
  if (dataType === 'boolean' || dataType === 'Boolean') return typeof value === 'boolean';
  if (dataType === 'string' || dataType === 'String') return typeof value === 'string' && value.length <= 4096;
  if (typeof value !== 'number' || !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) return false;
  const ranges: Record<string, [number, number]> = { Int16: [-32768, 32767], UInt16: [0, 65535], Int32: [-2147483648, 2147483647], UInt32: [0, 4294967295] };
  const range = ranges[dataType];
  return range ? Number.isInteger(value) && value >= range[0] && value <= range[1] : dataType !== 'Float' || (Number.isFinite(Math.fround(value)) && (value === 0 || Math.fround(value) !== 0));
}
export function validateSampleResult(protocol: 's7' | 'opcua', connection: S7DiagnosticConnection | OpcuaDiagnosticConnection, input: unknown): DiagnosticSampleValue[] {
  if (!Array.isArray(input) || input.length !== connection.points.length) throw new DiagnosticError('INVALID_CALLBACK', '样本结果不完整');
  // 只有兼容 OPC UA 驱动逐点给状态；S7 整组成败（坏点走范围拒绝），安全驱动尚未在真机上确认部分失败的形态
  const perPoint = protocol === 'opcua' && (connection as OpcuaDiagnosticConnection).driver === 'compat';
  return input.map((row, index) => {
    const expected = connection.points[index]!;
    const type = protocol === 's7' ? s7ScalarAddress(expected.source).kind : expected.dataType;
    if (!row || typeof row !== 'object' || row.source !== expected.source || row.dataType !== expected.dataType) throw new DiagnosticError('INVALID_CALLBACK', '样本身份、类型或质量与本次读取不一致');
    if (perPoint && row.quality === 'bad' && Object.keys(row).every(key => ['source', 'dataType', 'quality', 'status'].includes(key))) {
      return { source: expected.source, dataType: expected.dataType, quality: 'bad', error: opcuaStatusError(row.status) };
    }
    if (Object.keys(row).some(key => !['source', 'dataType', 'raw', 'quality'].includes(key)) || row.quality !== 'good' || !sampleValueValid(row.raw, type)) throw new DiagnosticError('INVALID_CALLBACK', '样本身份、类型或质量与本次读取不一致');
    // Match deployed flows: float32 sources report their shortest decimal, not the double's binary tail.
    const float32 = protocol === 's7' ? s7ScalarAddress(expected.source).float32 : expected.dataType === 'Float';
    const raw = float32 && typeof row.raw === 'number' ? float32Decimal(row.raw) : row.raw;
    return { source: expected.source, dataType: expected.dataType, raw, quality: 'good' };
  });
}
