import type { FieldTagRecord } from '../../api/types.ts';
import { paginateRows } from '../flows/components/table-pagination.ts';
import { t } from '../../i18n/index.ts';
export const fieldServiceLabel = (serviceCode: string): string => serviceCode || t('field.services.legacy');
export const fieldTagKey = (tag: Pick<FieldTagRecord, 'instanceId' | 'nodeId' | 'serviceCode' | 'tagId'>): string =>
  JSON.stringify([tag.instanceId, tag.nodeId, tag.serviceCode || '', tag.tagId]);
export function fieldServiceOptions(tags: FieldTagRecord[]) {
  const counts = new Map<string, number>();
  for (const tag of tags) counts.set(tag.serviceCode || '', (counts.get(tag.serviceCode || '') ?? 0) + 1);
  return [{ label: t('field.services.all', { count: tags.length }), value: '*' },
    ...[...counts].sort(([a], [b]) => a.localeCompare(b)).map(([value, count]) => ({ value, label: t('field.services.option', { label: fieldServiceLabel(value), count }) }))];
}
export function fieldTagPage(tags: FieldTagRecord[], serviceCode: string, page: number) {
  const filtered = tags.filter(tag => serviceCode === '*' || (tag.serviceCode || '') === serviceCode)
    .sort((a, b) => (a.serviceCode || '').localeCompare(b.serviceCode || '') || a.tagId.localeCompare(b.tagId));
  return { ...paginateRows(filtered, page), total: filtered.length };
}
