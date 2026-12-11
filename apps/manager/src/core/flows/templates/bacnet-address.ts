import { TemplateError } from '../types.ts';
import { MAX_TEMPLATE_POINTS } from './limits.ts';
import { rawPointMappings, resolvePoints } from './service-mapping.ts';

/** What a property reports: binary present-values are enumerated 0/1, so they may map to numbers or booleans. */
export type BacnetKind = 'number' | 'binary' | 'boolean' | 'string' | 'any';

export interface BacnetAddress { objectType: number; instance: number; property: number; kind: BacnetKind; label: string }
/** One object property read once per cycle; every alias of the same property receives its value. */
export interface BacnetRef { oid: number; property: number; label: string; aliases: string[] }
export interface BacnetRequestPlan { label: string; refs: BacnetRef[] }
export interface BacnetPlan { requests: BacnetRequestPlan[]; points: ReturnType<typeof rawPointMappings>['points'] }

export const MAX_BACNET_REQUESTS = 64;
export const MAX_BACNET_BATCH = 50;
const INSTANCE_LIMIT = 4194302; // 4194303 is the wildcard instance
const PROPERTY_LIMIT = 4194303;

/** Standard object types (ASHRAE 135 BACnetObjectType) with the abbreviations common in BMS point lists. */
const OBJECT_TYPES: [number, string, string[]][] = [
  [0, 'analog-input', ['AI']], [1, 'analog-output', ['AO']], [2, 'analog-value', ['AV']],
  [3, 'binary-input', ['BI']], [4, 'binary-output', ['BO']], [5, 'binary-value', ['BV']],
  [8, 'device', ['DEV']], [13, 'multi-state-input', ['MI', 'MSI']], [14, 'multi-state-output', ['MO', 'MSO']],
  [19, 'multi-state-value', ['MV', 'MSV']], [23, 'accumulator', ['ACC']], [40, 'characterstring-value', ['CSV']],
  [45, 'integer-value', ['IV']], [46, 'large-analog-value', ['LAV']], [48, 'positive-integer-value', ['PIV']],
];
const TYPE_BY_NAME = new Map(OBJECT_TYPES.flatMap(([id, name, short]) => [[name.toUpperCase(), id], ...short.map(alias => [alias, id] as [string, number])]));
const TYPE_LABEL = new Map(OBJECT_TYPES.map(([id, , short]) => [id, short[0]!]));

const PROPERTIES: [number, string][] = [
  [85, 'present-value'], [111, 'status-flags'], [81, 'out-of-service'], [103, 'reliability'],
  [36, 'event-state'], [77, 'object-name'], [28, 'description'], [117, 'units'],
];
const PROPERTY_BY_NAME = new Map<string, number>([...PROPERTIES.map(([id, name]) => [name.toUpperCase(), id] as [string, number]), ['PV', 85]]);
const PROPERTY_LABEL = new Map(PROPERTIES);
/** all / optional / required expand into many properties and never form one scalar. */
const LIST_PROPERTIES = new Set([8, 80, 105]);

const PATTERN = /^(?:([A-Z][A-Z-]*?):?|(\d{1,4}):)(\d{1,7})(?:\/([A-Z][A-Z-]*|\d{1,7}))?$/;

function kindOf(objectType: number, property: number): BacnetKind {
  if (property === 85) {
    if ([0, 1, 2, 13, 14, 19, 23, 45, 46, 48].includes(objectType)) return 'number';
    if ([3, 4, 5].includes(objectType)) return 'binary';
    return objectType === 40 ? 'string' : 'any';
  }
  if ([111, 103, 36, 117].includes(property)) return 'number';
  if (property === 81) return 'boolean';
  return property === 77 || property === 28 ? 'string' : 'any';
}

/** Parse `AI:1`, `AI1`, `analog-input:1/status-flags`, `130:5/85` into an object identifier and property. */
export function bacnetAddress(value: unknown): BacnetAddress {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  const match = PATTERN.exec(text);
  if (!match) throw new TemplateError('BACnet 地址请使用 AI:1、BV:3、AV:7/status-flags 或 对象类型号:实例号/属性号 格式');
  let objectType: number;
  if (match[1] !== undefined) {
    const known = TYPE_BY_NAME.get(match[1]);
    if (known === undefined) throw new TemplateError(`BACnet 对象类型 ${match[1]} 不在常用缩写中，请改用对象类型号，例如 130:1`);
    objectType = known;
  } else {
    objectType = Number(match[2]);
    if (objectType > 1023) throw new TemplateError('BACnet 对象类型号应为 0–1023');
  }
  const instance = Number(match[3]);
  if (instance > INSTANCE_LIMIT) throw new TemplateError(`BACnet 实例号应为 0–${INSTANCE_LIMIT}`);
  let property = 85;
  if (match[4] !== undefined) {
    if (/^\d+$/.test(match[4])) property = Number(match[4]);
    else {
      const named = PROPERTY_BY_NAME.get(match[4]);
      if (named === undefined) throw new TemplateError(`BACnet 属性 ${match[4].toLowerCase()} 不在常用名称中，请改用属性号，例如 AI:1/85`);
      property = named;
    }
  }
  if (property > PROPERTY_LIMIT) throw new TemplateError(`BACnet 属性号应为 0–${PROPERTY_LIMIT}`);
  if (LIST_PROPERTIES.has(property)) throw new TemplateError('BACnet 的 all、optional、required 属性会返回多个值，不能作为单个点位');
  const label = `${TYPE_LABEL.get(objectType) ?? objectType}:${instance}${property === 85 ? '' : `/${PROPERTY_LABEL.get(property) ?? property}`}`;
  return { objectType, instance, property, kind: kindOf(objectType, property), label };
}

const rowLabel = (point: Record<string, unknown>, index: number) => `点位第 ${index + 1} 行（${String(point.property)}）`;

function checkMapping(address: BacnetAddress, point: Record<string, unknown>): void {
  if (point.dataType !== 'number' && (point.scale !== 1 || point.offset !== 0)) throw new TemplateError('布尔和文本点位不支持数值倍率或偏移');
  if (address.kind === 'number' && point.dataType === 'boolean') throw new TemplateError('数值属性不能直接映射为布尔值；二进制对象（BI/BO/BV）的当前值可以映射为布尔');
  if (address.kind === 'boolean' && point.dataType === 'number') throw new TemplateError('该属性返回布尔值，请选择布尔或文本类型');
  if (address.kind === 'string' && point.dataType !== 'string') throw new TemplateError('该属性返回文本，只能映射为文本类型');
}

/**
 * Deduplicate properties, keep each object's properties together and split them into ReadPropertyMultiple requests
 * of at most `batchSize` properties, so replies stay unsegmented for devices with small APDU limits.
 */
export function buildBacnetPlan(points: Record<string, unknown>[], serviceCode: unknown, batchSize: number): BacnetPlan {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_BACNET_BATCH) throw new TemplateError(`每次请求的属性数应为 1–${MAX_BACNET_BATCH}`);
  if (!points.length || points.length > MAX_TEMPLATE_POINTS) throw new TemplateError(`采集点位总数应为 1–${MAX_TEMPLATE_POINTS} 个`);
  const normalized = points.map((point, index) => {
    try {
      const address = bacnetAddress(point.source);
      checkMapping(address, point);
      return { ...point, source: `${address.objectType}:${address.instance}/${address.property}` };
    } catch (error) { throw new TemplateError(`${rowLabel(point, index)}：${(error as Error).message}`); }
  });
  const raw = rawPointMappings(resolvePoints(normalized, serviceCode));
  const refs = new Map<string, BacnetRef>(), objects = new Map<number, BacnetRef[]>();
  for (const read of raw.reads) {
    let ref = refs.get(read.source);
    if (!ref) {
      const address = bacnetAddress(read.source);
      const oid = address.objectType * (INSTANCE_LIMIT + 2) + address.instance;
      ref = { oid, property: address.property, label: address.label, aliases: [] };
      refs.set(read.source, ref);
      objects.set(oid, [...(objects.get(oid) ?? []), ref]);
    }
    ref.aliases.push(read.alias);
  }
  const ordered = [...objects.values()].flat(), requests: BacnetRequestPlan[] = [];
  for (let at = 0; at < ordered.length; at += batchSize) {
    const batch = ordered.slice(at, at + batchSize);
    requests.push({ label: batch.length === 1 ? batch[0]!.label : `${batch[0]!.label} 等 ${batch.length} 个属性`, refs: batch });
  }
  if (requests.length > MAX_BACNET_REQUESTS) throw new TemplateError(`点位分为 ${requests.length} 个请求，超过 ${MAX_BACNET_REQUESTS} 个；请增大每次请求的属性数或拆分为多个模板`);
  return { requests, points: raw.points.map(point => ({ ...point, source: point.rawAlias })) };
}
