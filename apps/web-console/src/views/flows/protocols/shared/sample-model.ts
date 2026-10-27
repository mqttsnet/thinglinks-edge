import type { ProtocolReadTask, SampleProtocol } from '../../../../api/types.ts';
import { canonicalOpcuaSource, sameSampleSource } from './opcua-source.ts';
import { effectiveService } from '../../service-identity.ts';
const rows = (values: Record<string, unknown>): Record<string, unknown>[] => Array.isArray(values.points) ? values.points : [];
export function protocolSampleRequest(protocol: SampleProtocol, values: Record<string, unknown>, groupKey?: string): Record<string, unknown> {
  const points = rows(values);
  const seen = new Set<unknown>();
  const readPoints: Record<string, unknown>[] = protocol === 'opcua' ? points.map(point => ({ ...point, source: canonicalOpcuaSource(point.source) ?? point.source })) : points;
  const unique = readPoints.filter(point => { if (seen.has(point.source)) return false; seen.add(point.source); return true; }).slice(0, 10);
  if (protocol === 's7') return { host: values.host, port: values.port ?? 102, rack: values.rack ?? 0, slot: values.slot ?? 1,
    timeoutMs: values.timeoutMs ?? 3000, points: unique.map(({ source, dataType }) => ({ source, dataType })) };
  if (protocol === 'opcua') return { endpoint: values.endpoint, driver: values.driver ?? 'compat', timeoutMs: values.timeoutMs ?? 8000,
    securityPolicy: values.securityPolicy ?? 'None', securityMode: values.securityMode ?? 'None',
    applicationUri: values.applicationUri ?? 'urn:thinglinks:edge:opcua', certificateFile: values.certificateFile ?? '',
    privateKeyFile: values.privateKeyFile ?? '', trustedCertificates: values.trustedCertificates ?? '', revocationList: values.revocationList ?? '',
    points: unique.map(({ source, dataType }) => ({ source, dataType })) };
  return { host: values.host, port: values.port ?? 502, unitId: values.unitId ?? 1, interval: values.interval ?? 5,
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
  if (typeof scale !== 'number' || !Number.isFinite(scale) || Math.abs(scale) > 1e12 || typeof offset !== 'number' || !Number.isFinite(offset) || Math.abs(offset) > 1e12) throw new Error('倍率或偏移无效');
  if (['Boolean', 'String', 'boolean', 'string'].includes(String(dataType)) && (scale !== 1 || offset !== 0)) throw new Error('布尔和文本点位不支持数值倍率或偏移');
  const numericSafe = (number: number) => Number.isFinite(number) && (!Number.isInteger(number) || Number.isSafeInteger(number));
  if (typeof value === 'number' && !numericSafe(value)) throw new Error('原始数值超出安全范围');
  if (dataType === 'number' || ['Double', 'Float', 'Int16', 'UInt16', 'Int32', 'UInt32'].includes(String(dataType))) {
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim() !== '')) throw new Error('点位不是数值');
    value = Number(value);
  } else if (dataType === 'boolean' || dataType === 'Boolean') {
    if (![true, false, 0, 1].includes(value as boolean)) throw new Error('点位不是布尔值');
    value = Boolean(value);
  } else if (dataType === 'string' || dataType === 'String') {
    if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error('点位不是标量');
    value = String(value);
  }
  if (typeof value === 'number') {
    if (!numericSafe(value)) throw new Error('点位不是安全的有限数值');
    value = value * scale + offset;
    if (!numericSafe(value as number)) throw new Error('换算结果超出安全范围');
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
      const identity = { ...sample, property: point.property || '尚未映射', serviceCode: effectiveService(point.serviceCode, values.serviceCode) };
      try {
        if (!mappings.length) throw new Error('样本地址未匹配当前点表，请重新试读');
        return { ...identity, value: convertSample(sample.raw, point.dataType ?? sample.dataType, point.scale === undefined ? 1 : point.scale, point.offset === undefined ? 0 : point.offset), error: undefined };
      }
      catch (error) { return { ...identity, value: undefined, error: error instanceof Error ? error.message : '点位换算失败' }; }
    });
  });
}
