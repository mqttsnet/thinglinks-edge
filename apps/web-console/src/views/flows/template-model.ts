import type { ApplyPreview, FlowTemplate, TemplateApplyOptions, TemplateCategory, TemplateDeployMode, TemplateParameter } from '../../api/types.ts';
import { t, type Key, serverText } from '../../i18n/index.ts';

const categoryKeys: Record<TemplateCategory, Key> = {
  industrial: 'templates.category.industrial', network: 'templates.category.network',
  building: 'templates.category.building', power: 'templates.category.power',
  environment: 'templates.category.environment',
  custom: 'templates.category.custom',
};
const categoryValues = Object.keys(categoryKeys) as TemplateCategory[];
/** A function so labels follow the display language; call it in render or computed. */
export function categoryOptions(): { label: string; value: TemplateCategory }[] {
  return categoryValues.map((value) => ({ label: t(categoryKeys[value]), value }));
}
export function categoryLabel(category?: string): string {
  const value = category ?? 'custom';
  return (categoryValues as string[]).includes(value) ? t(categoryKeys[value as TemplateCategory]) : value;
}
export interface TemplateGroup { category: string; label: string; items: FlowTemplate[] }
/** Catalogue order first; a category this console does not know yet is kept, after the known ones. */
export function groupByCategory(templates: FlowTemplate[]): TemplateGroup[] {
  const groups = new Map<string, FlowTemplate[]>();
  for (const template of templates) {
    const category = template.category ?? 'custom';
    groups.set(category, [...(groups.get(category) ?? []), template]);
  }
  const known: string[] = categoryValues;
  const rank = (category: string) => { const index = known.indexOf(category); return index < 0 ? known.length : index; };
  return [...groups.entries()]
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([category, items]) => ({ category, label: categoryLabel(category), items }));
}
/** 模板参数的标签、说明和选项按当前语言显示；取值和键名不变 */
export function localizedFields(fields: TemplateParameter[]): TemplateParameter[] {
  return fields.map((field) => ({ ...field, label: serverText(field.label),
    ...(field.description ? { description: serverText(field.description) } : {}),
    ...(field.disabledReason ? { disabledReason: serverText(field.disabledReason) } : {}),
    ...(field.options ? { options: field.options.map((option) => ({ ...option, label: serverText(option.label) })) } : {}),
    ...(field.columns ? { columns: localizedFields(field.columns) } : {}) }));
}
/** 内置模板的名称和说明按当前语言显示；自己保存的模板保持原样 */
export function templateName(template: FlowTemplate): string {
  return isBuiltin(template) ? serverText(template.name) : template.name;
}
export function templateDescription(template: FlowTemplate): string {
  return isBuiltin(template) ? serverText(template.description) : template.description;
}
export function isBuiltin(template: FlowTemplate): boolean {
  return template.origin === 'builtin' || template.id.startsWith('builtin:');
}
export interface TemplateFilters { source: string; category: string; protocol: string; search: string }
export function filterTemplates(templates: FlowTemplate[], filters: TemplateFilters): FlowTemplate[] {
  const query = filters.search.trim().toLocaleLowerCase();
  return templates.filter((template) =>
    (!filters.source || (isBuiltin(template) ? 'builtin' : 'custom') === filters.source)
    && (!filters.category || (template.category ?? 'custom') === filters.category)
    && (!filters.protocol || template.protocols?.includes(filters.protocol))
    && (!query || [template.name, template.description, templateName(template), templateDescription(template), ...(template.protocols ?? [])]
      .join(' ').toLocaleLowerCase().includes(query)));
}

/** Defaults are copied so editing one point never mutates catalogue metadata or the next dialog. */
export function initialParameters(fields: TemplateParameter[] = []): Record<string, unknown> {
  return Object.fromEntries(fields.map((field) => [field.key,
    field.default !== undefined ? JSON.parse(JSON.stringify(field.default))
      : field.type === 'table' ? [] : field.type === 'boolean' ? false
        : field.type === 'number' || field.type === 'select' ? null : '',
  ]));
}
export const newTableRow = initialParameters;

export function previewAllowsDeploy(
  template: FlowTemplate, preview: ApplyPreview | null, requestedMode: TemplateDeployMode = 'replace',
): boolean {
  if (!preview || preview.deployable === false || preview.dependencyIssues?.length) return false;
  // An older server ignores unknown request fields and replaces flows. Never mistake that for append.
  if (requestedMode === 'append' && preview.mode !== 'append') return false;
  if (preview.mode && preview.mode !== requestedMode) return false;
  if (isBuiltin(template) || template.requirements?.length) return preview.deployable === true && preview.compat.checked && preview.compat.ok;
  return true;
}

/** A parameter/target/mode change also invalidates responses which are still in flight. */
export function createPreviewGate() {
  let generation = 0;
  return {
    begin: () => ++generation,
    invalidate: () => { generation++; },
    current: (ticket: number) => ticket === generation,
  };
}


/** Only server-owned builtin definitions and trusted configured copies can expose editable parameters. */
export function configurableTemplate(template: FlowTemplate): boolean {
  if (template.origin === 'builtin' || template.origin === undefined && template.id.startsWith('builtin:')) return true;
  return template.origin === 'custom' && Boolean(template.derivedFrom?.templateId.startsWith('builtin:')
    && template.derivedFrom.revision && template.parameters?.length && template.parameterValues
    && typeof template.parameterValues === 'object' && !Array.isArray(template.parameterValues));
}
export function templateParameters(template: FlowTemplate): Record<string, unknown> {
  if (!configurableTemplate(template)) return {};
  const values = initialParameters(template.parameters);
  // 目录里的示例点位带着示例属性。部署时留空，否则试读结果会显示用户没填过的属性，忘记改还会部署上去
  if (Array.isArray(values['points'])) values['points'] = values['points'].map((point: Record<string, unknown>) => ({ ...point, property: '' }));
  for (const field of template.parameters ?? []) {
    const saved = template.parameterValues?.[field.key];
    if (saved !== undefined) values[field.key] = JSON.parse(JSON.stringify(saved));
  }
  return values;
}
export function sourceBuiltinId(template: FlowTemplate): string | undefined {
  if (!configurableTemplate(template)) return undefined;
  return isBuiltin(template) ? template.id : template.derivedFrom?.templateId;
}
export type TemplateConfigurationSource = 'parameters' | 'snapshot';
export function configurableCopy(template: FlowTemplate): boolean {
  return template.origin === 'custom' && configurableTemplate(template);
}
export function parameterEditingAllowed(template: FlowTemplate, source: TemplateConfigurationSource): boolean {
  return configurableTemplate(template) && (!configurableCopy(template) || source === 'parameters');
}
export function effectiveTemplateParameters(
  template: FlowTemplate, edited: Record<string, unknown>, source: TemplateConfigurationSource,
): Record<string, unknown> {
  return configurableCopy(template) && source === 'snapshot' ? templateParameters(template) : edited;
}
export function templateApplyOptions(
  template: FlowTemplate, mode: TemplateDeployMode, parameters: Record<string, unknown>, expectedRevision?: string,
  source: TemplateConfigurationSource = 'parameters',
): TemplateApplyOptions {
  return { mode, ...(parameterEditingAllowed(template, source) ? { parameters } : {}), ...(expectedRevision ? { expectedRevision } : {}) };
}
export function deploymentFeedback(preview: ApplyPreview, eligible: boolean, applying: boolean) {
  if (applying) return { type: 'info' as const, text: t('templates.deploy.deploying') };
  if (!eligible) return { type: 'warning' as const, text: t('templates.deploy.notEligible') };
  return preview.compat.checked && preview.compat.ok
    ? { type: 'success' as const, text: t('templates.deploy.checkPassed') }
    : { type: 'warning' as const, text: t('templates.deploy.reviewNotes') };
}
