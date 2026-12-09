import { TemplateError } from '../types.ts';
import { MAX_TEMPLATE_POINTS } from './limits.ts';
import { rawPointMappings, resolvePoints } from './service-mapping.ts';

/** Every resource is one confirmable GET per cycle; keep a cycle within reach of the device. */
export const MAX_COAP_RESOURCES = 32;

export interface CoapSource { resource: string; path: string[]; query: string[]; field: string[] }
/** One resource read once per cycle; each read takes the JSON path `field` (empty: the whole payload) into an alias. */
export interface CoapResource { resource: string; path: string[]; query: string[]; reads: [string, string[]][] }
export interface CoapPlan { resources: CoapResource[]; points: ReturnType<typeof rawPointMappings>['points'] }

const BLOCKED = new Set(['__proto__', 'prototype', 'constructor']);

function decodeSegment(segment: string, what: string): string {
  let text: string;
  try { text = decodeURIComponent(segment); } catch { throw new TemplateError(`${what}含有无效的百分号编码`); }
  if (Buffer.byteLength(text) > 255) throw new TemplateError(`${what}的每一段不能超过 255 字节`);
  return text;
}

/** `/sensors/env?unit=c#data.humidity`: Uri-Path segments, Uri-Query parameters, then a JSON path in the payload. */
export function coapSource(value: unknown): CoapSource {
  const text = String(value ?? '').trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) throw new TemplateError('只填写路径，如 /sensors/temp；设备地址和端口在连接设置中填写');
  const hash = text.indexOf('#');
  const target = hash < 0 ? text : text.slice(0, hash), fieldText = hash < 0 ? undefined : text.slice(hash + 1).trim();
  const [pathText = '', queryText] = target.trim().split(/\?(.*)/s);
  const bare = pathText.replace(/^\//, '');
  if (!bare) throw new TemplateError('请填写资源路径，如 /sensors/temp');
  const path = bare.split('/').map(segment => {
    if (!segment) throw new TemplateError('资源路径含有空的路径段');
    if (segment === '.' || segment === '..') throw new TemplateError('资源路径不能含有 . 或 .. 段');
    return decodeSegment(segment, '资源路径');
  });
  if (queryText !== undefined && !queryText) throw new TemplateError('查询参数为空，请删除末尾的 ?');
  const query = queryText === undefined ? [] : queryText.split('&').map(part => {
    if (!part) throw new TemplateError('查询参数含有空项');
    return decodeSegment(part, '查询参数');
  });
  let field: string[] = [];
  if (fieldText !== undefined) {
    field = fieldText.split('.');
    if (!fieldText || field.some(key => !key || BLOCKED.has(key))) throw new TemplateError('# 后的 JSON 路径无效，请写成 data.temperature 形式');
  }
  return { resource: `/${bare}${queryText === undefined ? '' : `?${queryText}`}`, path, query, field };
}

const rowLabel = (point: Record<string, unknown>, index: number) => `点位第 ${index + 1} 行（${String(point.property)}）`;

export function buildCoapPlan(points: Record<string, unknown>[], serviceCode: unknown): CoapPlan {
  if (!points.length || points.length > MAX_TEMPLATE_POINTS) throw new TemplateError(`采集点位总数应为 1–${MAX_TEMPLATE_POINTS} 个`);
  const normalized = points.map((point, index) => {
    try {
      const source = coapSource(point.source);
      return { ...point, source: `${source.resource}${source.field.length ? `#${source.field.join('.')}` : ''}` };
    } catch (error) { throw new TemplateError(`${rowLabel(point, index)}：${(error as Error).message}`); }
  });
  const raw = rawPointMappings(resolvePoints(normalized, serviceCode));
  const resources = new Map<string, CoapResource>();
  for (const read of raw.reads) {
    const source = coapSource(read.source);
    let resource = resources.get(source.resource);
    if (!resource) { resource = { resource: source.resource, path: source.path, query: source.query, reads: [] }; resources.set(source.resource, resource); }
    resource.reads.push([read.alias, source.field]);
  }
  if (resources.size > MAX_COAP_RESOURCES) throw new TemplateError(`点位共涉及 ${resources.size} 个资源，超过 ${MAX_COAP_RESOURCES} 个；请合并资源或拆分为多个模板`);
  return { resources: [...resources.values()], points: raw.points.map(point => ({ ...point, source: point.rawAlias })) };
}
