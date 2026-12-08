<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { NButton, NEmpty, NFormItem, NPagination, NTag } from 'naive-ui';
import type { TemplateParameter } from '../../../../api/types';
import type { ModelOptionResolver } from '../../cloud-model';
import ParameterScalar from '../../components/ParameterScalar.vue';
import { paginateRows, appendTableRow, deleteTableRow, tableRowLimit } from '../../components/table-pagination';
import { newTableRow } from '../../template-model';
import { updateModbusPoint } from './sparse-point-import';
import { t } from '../../../../i18n/index.ts';
const props = defineProps<{ field: TemplateParameter; values: Record<string, unknown>; disabled?: boolean; mode?: 'acquisition' | 'mapping' | 'all'; optionsFor?: ModelOptionResolver | undefined }>();
const emit = defineEmits<{ 'update:values': [values: Record<string, unknown>] }>();
const rows = computed<Record<string, unknown>[]>(() => Array.isArray(props.values.points) ? props.values.points : []);
const page = ref(1), limit = computed(() => tableRowLimit(props.field));
const visible = computed(() => paginateRows(rows.value, page.value));
watch(() => rows.value.length, () => { page.value = visible.value.page; });
const mapping = (key: string) => ['property', 'serviceCode'].includes(key);
function columns(row: Record<string, unknown>) {
  return (props.field.columns ?? []).filter(column => props.mode === 'mapping' ? mapping(column.key) : props.mode === 'acquisition' ? !mapping(column.key) : true).map(column => {
    const bit = ['1', '2'].includes(String(row.functionCode ?? '3'));
    if (column.key === 'dataType') return { ...column, options: (column.options ?? []).filter(option => (option.value === 'boolean') === bit) };
    if (bit && ['scale', 'offset'].includes(column.key)) return { ...column, disabledReason: t('protocols.modbus.editor.bitNoScale') };
    return column;
  });
}
function update(index: number, key: string, value: unknown) {
  if (props.disabled) return;
  const next = rows.value.map((row, i) => i === index ? updateModbusPoint(row, key, value) : row);
  emit('update:values', { ...props.values, points: next });
}
function add() {
  if (props.disabled) return;
  const row = newTableRow(props.field.columns);
  for (const key of ['unitId', 'pollInterval']) if (row[key] === null || row[key] === undefined) delete row[key];
  const next = appendTableRow(rows.value, row, limit.value);
  emit('update:values', { ...props.values, points: next.rows }); page.value = next.page;
}
function remove(index: number) { if (!props.disabled) emit('update:values', { ...props.values, points: deleteTableRow(rows.value, index) }); }
</script>
<template>
  <div class="modbus-points">
    <p class="hint">{{ t('protocols.modbus.editor.hint') }}</p>
    <NEmpty v-if="!rows.length" size="small" :description="t('protocols.modbus.editor.empty')" />
    <section v-for="{ value: row, index } in visible.items" :key="index" class="point">
      <div class="heading"><b>{{ t('protocols.common.point', { index: index + 1 }) }}</b><NTag size="small" :bordered="false">{{ t('protocols.modbus.editor.tag', { fc: String(row.functionCode || '3'), address: String(row.source || '0'), property: String(row.property || t('protocols.modbus.editor.propertyPending')) }) }}</NTag>
        <NButton size="tiny" type="error" secondary :disabled="disabled" :aria-label="t('protocols.modbus.editor.deletePoint', { index: index + 1 })" @click="remove(index)">{{ t('common.delete') }}</NButton></div>
      <div class="columns"><NFormItem v-for="column in columns(row)" :key="column.key" :label="column.label" :required="column.required ?? false">
        <div class="field"><ParameterScalar :field="column" :value="column.key === 'functionCode' ? row.functionCode ?? '3' : row[column.key]" :disabled="disabled" :label="t('protocols.modbus.editor.fieldLabel', { index: index + 1, label: column.label })"
          :suggestions="optionsFor?.(column.key, 'points', row) ?? []" @update:value="update(index, column.key, $event)" />
          <small v-if="column.description" class="hint">{{ column.description }}</small></div>
      </NFormItem></div>
    </section>
    <div class="footer"><NButton v-if="mode !== 'mapping'" size="small" :disabled="disabled || rows.length >= limit" @click="add">{{ t('protocols.modbus.editor.addPoint') }}</NButton>
      <span class="hint">{{ t('protocols.modbus.editor.count', { count: rows.length, limit }) }}</span><NPagination v-if="visible.pageCount > 1" v-model:page="page" :page-count="visible.pageCount" :page-slot="5" size="small" :aria-label="t('protocols.modbus.editor.paginationLabel')" /></div>
  </div>
</template>
<style scoped>
.modbus-points,.field { min-width:0; width:100%; }.point { border:1px solid var(--border);border-radius:var(--rs);padding:12px;margin-bottom:12px; }
.heading,.footer {display:flex;align-items:center;flex-wrap:wrap;gap:8px}.heading {margin-bottom:12px}.heading button {margin-left:auto}.columns {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 16px}.hint {color:var(--text-2);font-size:var(--fs-xs);overflow-wrap:anywhere}small.hint{display:block;margin-top:4px}.footer {justify-content:space-between}@media(max-width:560px){.columns{grid-template-columns:1fr}}
</style>
