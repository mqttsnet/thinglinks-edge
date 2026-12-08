/**
 * 把驱动报出的错误落到具体点位上。
 *
 * 驱动不会逐点告诉我们哪里错了，各家方式不同：
 * - S7（nodes7）：任一点返回码异常就整组抛错，文案里带出错的请求范围（区域、数据块、字节地址、长度）和固定描述；
 *   与这个范围重叠的点判为 bad，其余点这一轮没读到（unread），排除坏点后可以重读。
 * - OPC UA：每个点有自己的状态码。
 * - Modbus：设备对整个读取块回异常码，块内的点一起判为 bad。
 *
 * detail 只放驱动的固定文案、状态名或异常码 —— 不带原始报文，也不带地址以外的设备信息。
 */
import { s7ScalarAddress } from '../../flows/templates/industrial-address.ts';
import { DiagnosticError, type DiagnosticPointError, type DiagnosticPointErrorCode, type DiagnosticPointSummary, type DiagnosticSampleValue, type SampleDiagnosticPoint } from './types.ts';

const invalid = () => new DiagnosticError('INVALID_CALLBACK', '试读回报的点位错误无效。');

// nodes7 constants.proto.area
const S7_AREAS: Record<string, number> = { P: 128, I: 129, E: 129, Q: 130, A: 130, M: 131, C: 28, T: 29 };
const S7_DB_AREA = 132;

export interface S7PointSpan { area: number; db: number; start: number; end: number }

export function s7PointSpan(source: string): S7PointSpan {
  const { width } = s7ScalarAddress(source);
  const match = /^(?:DB(\d+),)?([A-Z]+)(\d+)/.exec(source)!;
  const start = Number(match[3]);
  if (match[1] !== undefined) return { area: S7_DB_AREA, db: Number(match[1]), start, end: start + width };
  const area = S7_AREAS[match[2]!.charAt(0)];
  if (area === undefined) throw invalid();
  return { area, db: 0, start, end: start + width };
}

// nodes7 constants.proto.retvalDesc，原样比对，不接受其他文本
const S7_REASONS: Record<string, DiagnosticPointErrorCode> = {
  'Invalid address': 'address',
  'Object does not exist': 'address',
  'Accessing the object not allowed': 'access',
  'Data type not supported': 'type',
  'Data type inconsistent': 'type',
  'Hardware fault': 'device',
  Reserved: 'device',
};

export interface S7Rejection { area: number; db: number; address: number; length: number; reason: string }

function integer(value: unknown, min: number, max: number): number {
  const number = typeof value === 'string' && /^\d{1,8}$/.test(value) ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < min || number > max) throw invalid();
  return number;
}

export function parseS7Rejection(input: unknown): S7Rejection {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const body = input as Record<string, unknown>;
  if (Object.keys(body).some(key => !['area', 'db', 'address', 'length', 'reason'].includes(key))) throw invalid();
  const reason = body.reason;
  if (typeof reason !== 'string' || !(Object.hasOwn(S7_REASONS, reason) || /^<Unknown error code \d{1,3}>$/.test(reason))) throw invalid();
  return {
    area: integer(body.area, 0, 255),
    // 非数据块区域 nodes7 写的是 "DB [undefined]"
    db: body.db === 'undefined' || body.db === undefined ? 0 : integer(body.db, 0, 65535),
    address: integer(body.address, 0, 0x200000),
    length: integer(body.length, 1, 0x10000),
    reason,
  };
}

export function s7RejectedPoints(points: SampleDiagnosticPoint[], rejection: S7Rejection): DiagnosticSampleValue[] {
  const error: DiagnosticPointError = { code: S7_REASONS[rejection.reason] ?? 'device', detail: rejection.reason };
  const end = rejection.address + rejection.length;
  const result = points.map((point): DiagnosticSampleValue => {
    const span = s7PointSpan(point.source);
    const hit = span.area === rejection.area && (span.area !== S7_DB_AREA || span.db === rejection.db) && span.start < end && rejection.address < span.end;
    return hit ? { source: point.source, dataType: point.dataType, quality: 'bad', error } : { source: point.source, dataType: point.dataType, quality: 'unread' };
  });
  // 报回来的范围和本次请求的点对不上，说明回报不可信，不能把哪个点判成坏点
  if (!result.some(point => point.quality === 'bad')) throw invalid();
  return result;
}

const OPCUA_CODES: [RegExp, DiagnosticPointErrorCode][] = [
  [/^Bad(NodeIdUnknown|NodeIdInvalid|AttributeIdInvalid|IndexRangeInvalid|IndexRangeNoData|NoMatch)$/, 'address'],
  [/^Bad(NotReadable|UserAccessDenied|SecurityModeInsufficient|SecurityPolicyRejected|IdentityTokenRejected|IdentityTokenInvalid)$/, 'access'],
  [/^Bad(TypeMismatch|DataTypeIdUnknown|DataEncodingInvalid|DataEncodingUnsupported)$/, 'type'],
];

export function opcuaStatusError(status: unknown): DiagnosticPointError {
  const name = typeof status === 'string' && status.length <= 120 ? /^(?:Bad|Uncertain)[A-Za-z]{0,64}/.exec(status)?.[0] : undefined;
  if (!name) throw invalid();
  const code = OPCUA_CODES.find(([pattern]) => pattern.test(name))?.[1] ?? 'device';
  return { code, detail: name };
}

export function modbusExceptionError(exception: unknown): DiagnosticPointError {
  if (typeof exception !== 'number' || !Number.isInteger(exception) || exception < 1 || exception > 255) throw invalid();
  // 1 功能码不支持（读错了区域）、2 地址不支持、3 数量或范围非法：都是点表地址问题；其余是设备或网关故障
  return { code: exception <= 3 ? 'address' : 'device', detail: `Modbus exception ${exception}` };
}

export function pointSummary(points: Pick<DiagnosticSampleValue, 'quality'>[]): DiagnosticPointSummary {
  const summary = { good: 0, bad: 0, unread: 0 };
  for (const point of points) summary[point.quality]++;
  return summary;
}
