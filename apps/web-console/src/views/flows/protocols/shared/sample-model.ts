import type { ProtocolReadTask, SampleProtocol } from '../../../../api/types.ts';
import { canonicalOpcuaSource, sameSampleSource } from './opcua-source.ts';
import { effectiveService } from '../../service-identity.ts';
import { t, type Key } from '../../../../i18n/index.ts';
const POINT_ERRORS: Record<string, Key> = { address: 'protocols.sample.pointAddress', access: 'protocols.sample.pointAccess', type: 'protocols.sample.pointType', device: 'protocols.sample.pointDevice' };
const rows = (values: Record<string, unknown>): Record<string, unknown>[] => Array.isArray(values.points) ? values.points : [];
/** S7/OPC UA 去重后的物理采集地址；同一地址的多服务映射共用一次读取 */
export function samplePoints(protocol: 's7' | 'opcua', values: Record<string, unknown>): { source: unknown; dataType: unknown }[] {
  const seen = new Set<unknown>();
  const readPoints: Record<string, unknown>[] = protocol === 'opcua' ? rows(values).map(point => ({ ...point, source: canonicalOpcuaSource(point.source) ?? point.source })) : rows(values);
  return readPoints.filter(point => { if (seen.has(point.source)) return false; seen.add(point.source); return true; }).map(({ source, dataType }) => ({ source, dataType }));
}
/** 与 Manager 的单次上限和 370 秒预算一致：S7 每点按一次超时计，OPC UA 兼容驱动逐点串行另加会话开销 */
export const SAMPLE_BATCH_LIMIT = 50;
export function sampleBatchSize(protocol: 's7' | 'opcua', values: Record<string, unknown>): number {
  const timeout = Number(values.timeoutMs ?? (protocol === 's7' ? 3000 : 8000));
  const budget = 370000 - 13000 - (protocol === 'opcua' ? 10000 : 2000);
  if (!Number.isFinite(timeout) || timeout <= 0) return 1;
  return Math.max(1, Math.min(SAMPLE_BATCH_LIMIT, Math.floor(budget / timeout)));
}
export function sampleBatches(protocol: 's7' | 'opcua', values: Record<string, unknown>): { source: unknown; dataType: unknown }[][] {
  const points = samplePoints(protocol, values), size = sampleBatchSize(protocol, values), batches = [];
  for (let index = 0; index < points.length; index += size) batches.push(points.slice(index, index + size));
  return batches;
}
/** 由 Manager 按模板自身读取流程试读的模板（读取状态机或请求链），不单独拼连接参数 */
/** 设备主动发送的模板：试读临时接收第一条数据，不向设备发请求 */
const LISTEN_TEMPLATES = ['builtin:mqtt', 'builtin:tcp', 'builtin:udp', 'builtin:hj212'];
const TRIAL_TEMPLATES = ['builtin:mc', 'builtin:fins', 'builtin:enip', 'builtin:bacnet', 'builtin:dlt645', 'builtin:iec104', 'builtin:coap', 'builtin:snmp', 'builtin:http-poll', ...LISTEN_TEMPLATES];
export function templateTrialSupported(templateId: string): boolean { return TRIAL_TEMPLATES.includes(templateId); }
export function templateTrialListens(templateId: string): boolean { return LISTEN_TEMPLATES.includes(templateId); }
/** 第三步（云端映射）的字段：试读不上云，不发送；之后填写或修改它们也不会让试读结果过期 */
const CLOUD_MAPPING = new Set(['nodeId', 'deviceName', 'serviceCode', 'productIdentification', 'versionNo', 'downlinkEnabled', 'commands']);
/** 模板试读发送读取用到的模板参数（不含云端映射）；整张点表一次读完，结果按点位序号对回各行 */
export function templateSampleRequest(templateId: string, values: Record<string, unknown>): Record<string, unknown> {
  const parameters: Record<string, unknown> = Object.fromEntries(Object.entries(values).filter(([key]) => !CLOUD_MAPPING.has(key)));
  if (Array.isArray(values.points)) {
    parameters.points = values.points.map((point: unknown) => {
      if (!point || typeof point !== 'object' || Array.isArray(point)) return point;
      const { property: _property, serviceCode: _serviceCode, ...reading } = point as Record<string, unknown>;
      return reading;
    });
  }
  return { templateId, parameters };
}
/** batch 省略时包含全部点位：用于判断结果是否过期，不直接发给 Manager（S7/OPC UA 单次最多 50 点） */
export function protocolSampleRequest(protocol: SampleProtocol, values: Record<string, unknown>, groupKey?: string, batch?: { source: unknown; dataType: unknown }[]): Record<string, unknown> {
  const points = rows(values);
  if (protocol === 's7') return { host: values.host, port: values.port ?? 102, rack: values.rack ?? 0, slot: values.slot ?? 1,
    timeoutMs: values.timeoutMs ?? 3000, points: batch ?? samplePoints(protocol, values) };
  if (protocol === 'opcua') return { endpoint: values.endpoint, driver: values.driver ?? 'compat', timeoutMs: values.timeoutMs ?? 8000,
    securityPolicy: values.securityPolicy ?? 'None', securityMode: values.securityMode ?? 'None',
    applicationUri: values.applicationUri ?? 'urn:thinglinks:edge:opcua', certificateFile: values.certificateFile ?? '',
    privateKeyFile: values.privateKeyFile ?? '', trustedCertificates: values.trustedCertificates ?? '', revocationList: values.revocationList ?? '',
    points: batch ?? samplePoints(protocol, values) };
  return { host: values.host, port: values.port ?? 502, ...(values.framing !== undefined && values.framing !== 'tcp' ? { framing: values.framing } : {}),
    unitId: values.unitId ?? 1, interval: values.interval ?? 5,
    clientTimeout: values.clientTimeout ?? 2000, reconnectTimeout: values.reconnectTimeout ?? 5000,
    points: points.map((point, i) => ({ source: point.source, functionCode: point.functionCode ?? '3', dataType: point.dataType,
      property: `sample_${i}`, scale: 1, offset: 0,
      ...(point.unitId !== undefined ? { unitId: point.unitId } : {}), ...(point.pollInterval !== undefined ? { pollInterval: point.pollInterval } : {}) })),
    ...(groupKey ? { groupKey } : {}) };
}
export function sameSampleRequest(protocol: SampleProtocol, previous: Record<string, unknown>, values: Record<string, unknown>, groupKey?: string): boolean {
  return JSON.stringify(previous) === JSON.stringify(protocolSampleRequest(protocol, values, groupKey));
}
/** Mirror production scalar conversion before applying scale; raw protocol values remain visible. */
function convertSample(raw: unknown, dataType: unknown, scale: unknown, offset: unknown): unknown {
  let value = raw;
  if (typeof scale !== 'number' || !Number.isFinite(scale) || Math.abs(scale) > 1e12 || typeof offset !== 'number' || !Number.isFinite(offset) || Math.abs(offset) > 1e12) throw new Error(t('protocols.sample.invalidConversion'));
  if (['Boolean', 'String', 'boolean', 'string'].includes(String(dataType)) && (scale !== 1 || offset !== 0)) throw new Error(t('protocols.sample.textNoConversion'));
  const numericSafe = (number: number) => Number.isFinite(number) && (!Number.isInteger(number) || Number.isSafeInteger(number));
  if (typeof value === 'number' && !numericSafe(value)) throw new Error(t('protocols.sample.rawUnsafe'));
  if (dataType === 'number' || ['Double', 'Float', 'Int16', 'UInt16', 'Int32', 'UInt32'].includes(String(dataType))) {
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim() !== '')) throw new Error(t('protocols.sample.notNumber'));
    value = Number(value);
  } else if (dataType === 'boolean' || dataType === 'Boolean') {
    if (![true, false, 0, 1].includes(value as boolean)) throw new Error(t('protocols.sample.notBoolean'));
    value = Boolean(value);
  } else if (dataType === 'string' || dataType === 'String') {
    if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error(t('protocols.sample.notScalar'));
    value = String(value);
  }
  if (typeof value === 'number') {
    if (!numericSafe(value)) throw new Error(t('protocols.sample.notSafeNumber'));
    value = value * scale + offset;
    if (!numericSafe(value as number)) throw new Error(t('protocols.sample.resultUnsafe'));
    // Same 15-significant-digit tidy as the deployed flow, so previews match uploaded values.
    if ((scale !== 1 || offset !== 0) && !Number.isInteger(value)) value = Number((value as number).toPrecision(15));
  }
  return value;
}
export function sampleValues(samples: NonNullable<NonNullable<ProtocolReadTask['result']>['points']>, values: Record<string, unknown>) {
  const points = rows(values);
  return samples.flatMap(sample => {
    const matches = (point: Record<string, unknown>) => sameSampleSource(point.source, sample.source)
      && (sample.unitId === undefined || Number(point.unitId ?? values.unitId ?? 1) === sample.unitId)
      && (sample.functionCode === undefined || String(point.functionCode ?? '3') === String(sample.functionCode));
    const indexed = sample.pointIndex === undefined ? undefined : points[sample.pointIndex];
    const mappings = sample.pointIndex === undefined ? points.filter(matches) : indexed && matches(indexed) ? [indexed] : [];
    return (mappings.length ? mappings : [{}]).map(point => {
      const identity = { ...sample, property: point.property || t('protocols.sample.unmapped'), serviceCode: effectiveService(point.serviceCode, values.serviceCode) };
      try {
        if (!mappings.length) throw new Error(t('protocols.sample.unmatched'));
        if (sample.quality === 'unread') throw new Error(t('protocols.sample.unread'));
        if (sample.quality !== 'good') throw new Error(t(POINT_ERRORS[sample.error?.code ?? ''] ?? 'protocols.sample.pointDevice', { detail: sample.error?.detail ?? '' }));
        return { ...identity, value: convertSample(sample.raw, point.dataType ?? sample.dataType, point.scale === undefined ? 1 : point.scale, point.offset === undefined ? 0 : point.offset), error: undefined };
      }
      catch (error) { return { ...identity, value: undefined, error: error instanceof Error ? error.message : t('protocols.sample.conversionFailed') }; }
    });
  });
}
