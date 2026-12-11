<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { NButton, NEmpty, NFormItem, NPagination, NTag } from 'naive-ui';
import type { TemplateParameter } from '../../../api/types';
import type { ModelOptionResolver } from '../cloud-model';
import { newTableRow } from '../template-model';
import ParameterScalar from './ParameterScalar.vue';
import { appendTableRow, deleteTableRow, paginateRows, tableRowLimit, updateTableCell } from './table-pagination';
import { effectiveService } from '../service-identity';
import { t } from '../../../i18n/index.ts';
const props = defineProps<{ field: TemplateParameter; value: unknown; defaultService?: string; disabled?: boolean; optionsFor?: ModelOptionResolver | undefined }>();
const isCommand = computed(() => props.field.group === 'commands' || props.field.key === 'commands');
const emit = defineEmits<{ 'update:value': [value: Record<string, unknown>[]] }>();
const rows = computed<Record<string, unknown>[]>(() => Array.isArray(props.value) ? props.value : []);
const page = ref(1);
const rowLimit = computed(() => tableRowLimit(props.field));
const visible = computed(() => paginateRows(rows.value, page.value));
watch(() => rows.value.length, () => { page.value = visible.value.page; });
watch(() => props.field.key, () => { page.value = 1; });
function update(index: number, key: string, value: unknown) {
  if (!props.disabled) emit('update:value', updateTableCell(rows.value, index, key, value));
}
function add() {
  if (props.disabled) return;
  const next = appendTableRow(rows.value, newTableRow(props.field.columns), rowLimit.value);
  emit('update:value', next.rows); page.value = next.page;
}
function remove(index: number) {
  if (!props.disabled) emit('update:value', deleteTableRow(rows.value, index));
}
</script>

<template>
  <div class="table-field">
    <NEmpty v-if="rows.length === 0" size="small" :description="t(isCommand ? 'templates.params.emptyCommands' : 'templates.params.emptyPoints')" />
    <div v-for="{ value: row, index } in visible.items" :key="index" class="point-row">
      <div class="row-title">
        <b>{{ t(isCommand ? 'templates.params.rowTitleCommand' : 'templates.params.rowTitlePoint', { n: index + 1 }) }}</b>
        <NTag v-if="field.columns?.some(column => column.key === 'serviceCode')" size="small" :bordered="false">{{ effectiveService(row.serviceCode, defaultService) || t('templates.params.noService') }}</NTag>
        <NButton size="tiny" :disabled="disabled" type="error" secondary
          :aria-label="t('templates.params.deleteRowAria', { label: field.label, n: index + 1 })" @click="remove(index)">{{ t('common.delete') }}</NButton>
      </div>
      <div class="point-columns">
        <NFormItem v-for="column in field.columns" :key="column.key" :label="column.label"
          :required="column.required ?? false" class="point-cell">
          <div class="cell-input">
            <ParameterScalar :field="column" :value="row[column.key]" :disabled="disabled"
              :label="t('templates.params.cellAria', { label: field.label, n: index + 1, column: column.label })"
              :suggestions="optionsFor?.(column.key, field.key, row) ?? []"
              @update:value="update(index, column.key, $event)" />
            <small v-if="column.disabledReason" class="hint">{{ column.disabledReason }}</small>
            <small v-else-if="column.description" class="hint">{{ column.description }}</small>
          </div>
        </NFormItem>
      </div>
    </div>
    <div v-if="visible.pageCount > 1" class="table-pagination">
      <span class="hint">{{ t('templates.params.range', { from: visible.start + 1, to: visible.end, total: rows.length }) }}</span>
      <NPagination v-model:page="page" :page-count="visible.pageCount" :page-slot="5" size="small" :aria-label="t('templates.params.paginationAria', { label: field.label })" />
    </div>
    <NButton size="small" :disabled="disabled || rows.length >= rowLimit" @click="add">{{ t(isCommand ? 'templates.params.addCommand' : 'templates.params.addPoint') }}</NButton>
    <span class="hint count">{{ t('templates.params.rowCount', { count: rows.length, limit: rowLimit }) }}</span>
  </div>
</template>

<style scoped>
.table-field, .cell-input { width: 100%; min-width: 0; }
.point-row { padding: 12px; border: 1px solid var(--border); border-radius: var(--rs); margin-bottom: 12px; }
.row-title { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
.point-columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 16px; }
.point-cell { margin-bottom: 0; }
.hint { display: block; color: var(--text-2); font-size: var(--fs-xs); margin-top: 4px; overflow-wrap: anywhere; }
.table-pagination { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin: 12px 0; }
.count { display: inline; margin-left: 12px; }
@media (max-width: 560px) { .point-columns { grid-template-columns: 1fr; } }
</style>
