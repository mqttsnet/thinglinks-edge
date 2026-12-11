import type { TemplateParameter } from '../../../../api/types.ts';
import { tableRowLimit } from '../../components/table-pagination.ts';
import { parseRows, conversionNumber } from './delimited-text.ts';
import { pointImportColumns, pointImportHeaderHelp } from './point-import-columns.ts';
import { effectiveService, servicePointKey, validServiceCode, MAX_TEMPLATE_SERVICES } from '../../service-identity.ts';
import { t } from '../../../../i18n/index.ts';

export interface ImportedPoint { source: string; property: string; dataType: string; scale: number; offset: number; serviceCode?: string }
export interface PointImportPreview { rows: { line: number; point: ImportedPoint }[]; issues: string[] }
const blocked = new Set(['__proto__','prototype','constructor']);
const scalar = new Set(['number','boolean','string']);

/** Basic import validation uses the actual recipe schema. Final protocol validation stays at the Manager boundary. */
export function previewPointImport(text: string, schema: TemplateParameter, values: Record<string, unknown>): PointImportPreview {
  const result: PointImportPreview = {rows:[],issues:[]};
  try {
    const preserveSource = schema.columns?.find(c=>c.key==='source')?.preserveWhitespace;
    const records = parseRows(text.replace(/^\uFEFF/,''), !preserveSource);
    const header = records.shift();
    const indices = pointImportColumns(header?.cells);
    if (!header || !indices) {
      result.issues.push(pointImportHeaderHelp());return result;
    }
    const maxPoints = tableRowLimit(schema);
    if (!records.length || records.length > maxPoints) {
      result.issues.push(t('protocols.check.countRange', { max: maxPoints, count: records.length }));return result;
    }
    const columns = schema.columns ?? [];
    const types = columns.find(c=>c.key==='dataType')?.options?.map(o=>String(o.value)) ?? [];
    const properties = new Set<string>(), services = new Set<string>();
    for (const row of records) {
      const fail=(message:string)=>result.issues.push(t('protocols.check.row', { line: row.line, message }));
      if(row.cells.length!==header.cells.length){fail(t('protocols.check.columnCount'));continue;}
      const cell = (key: string) => row.cells[indices.get(key)!] ?? '';
      const source = preserveSource ? cell('source') : cell('source').trim();
      const property = cell('property').trim(), rawType = cell('dataType').trim(), scaleText = cell('scale').trim(), offsetText = cell('offset').trim();
      const serviceCode = cell('serviceCode').trim(), service = effectiveService(serviceCode, values.serviceCode);
      if (service && !validServiceCode(service)) { fail(t('protocols.check.serviceInvalid')); continue; }
      if (service) services.add(service);
      const dataType=types.find(type=>type.toLowerCase()===rawType.toLowerCase());
      const maxSourceLength = columns.find(c=>c.key==='source')?.max ?? 256;
      if(!source || source.length>maxSourceLength){fail(t('protocols.check.sourceLength', { max: maxSourceLength }));continue;}
      if(!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(property)||blocked.has(property)){fail(t('protocols.check.propertyFormat'));continue;}
      const identity = servicePointKey(service, property);
      if(properties.has(identity)){fail(t('protocols.check.duplicate', { service: service || t('protocols.check.defaultService'), property }));continue;}properties.add(identity);
      if(!dataType){fail(t('protocols.check.typeUnsupported'));continue;}
      if(values.format==='json'&&!scalar.has(dataType)){fail(t('protocols.check.jsonTypes'));continue;}
      if(values.format==='binary' && (!/^\d+$/.test(source)||!Number.isSafeInteger(Number(source))||Number(source)>65535||scalar.has(dataType))){fail(t('protocols.check.binarySource'));continue;}
      const scale=conversionNumber(scaleText,1),offset=conversionNumber(offsetText,0);
      if(scale===null||offset===null){fail(t('protocols.check.conversion'));continue;}
      result.rows.push({line:row.line,point:{source,property,dataType,scale,offset,...(indices.has('serviceCode') ? { serviceCode } : {})}});
    }
    if (services.size > MAX_TEMPLATE_SERVICES) result.issues.push(t('protocols.check.serviceLimit', { count: services.size, max: MAX_TEMPLATE_SERVICES }));
  } catch(error) {result.issues.push(error instanceof Error?error.message:t('protocols.check.unparsable'));}
  return result;
}

export function applyPointImport(values: Record<string,unknown>, preview: PointImportPreview): Record<string,unknown> {
  if(preview.issues.length||!preview.rows.length)throw new Error(t('protocols.check.previewFirst'));
  return {...values,points:preview.rows.map(row=>({...row.point}))};
}
