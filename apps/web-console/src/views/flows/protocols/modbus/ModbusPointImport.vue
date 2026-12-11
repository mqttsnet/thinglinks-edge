<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { NAlert, NButton, NFormItem, NInput, NSelect, NTable, NPagination } from 'naive-ui';
import {
  applyModbusPointImport, MODBUS_IMPORT_TYPES, previewModbusPointImport,
  type ModbusImportMode, type ModbusImportPreview,
} from './point-import.ts';

import type { TemplateParameter } from '../../../../api/types';
import { paginateRows, tableRowLimit } from '../../components/table-pagination';
import { MODBUS_READ_BATCH_SIZE } from './read-limits';
import { t } from '../../../../i18n/index.ts';
import I18nText from '../../../../i18n/I18nText.ts';

const props = defineProps<{ schema: TemplateParameter; values: Record<string, unknown>; disabled?: boolean }>();
const emit = defineEmits<{ 'update:values': [values: Record<string, unknown>] }>();
const text = ref('');
const mode = ref<ModbusImportMode>('relative');
const preview = ref<ModbusImportPreview | null>(null);
const applied = ref('');
const page = ref(1);
const maxPoints = computed(() => tableRowLimit(props.schema));
const visible = computed(() => paginateRows(preview.value?.rows ?? [], page.value));
const batches = computed(() => Math.ceil((preview.value?.quantity ?? 0) / MODBUS_READ_BATCH_SIZE));
watch(preview, () => { page.value = 1; });
const existingCount = computed(() => Array.isArray(props.values.points) ? props.values.points.length : 0);
const canApply = computed(() => preview.value !== null && preview.value.issues.length === 0 && preview.value.rows.length > 0);
const modes = computed(() => [
  { label: t('protocols.modbus.import.mode.relative'), value: 'relative' },
  { label: t('protocols.modbus.import.mode.absolute'), value: 'absolute' },
  { label: t('protocols.modbus.import.mode.manual'), value: 'manual' },
]);
const modeHint = computed(() => t(`protocols.modbus.import.modeHint.${mode.value}`));

// A changed input or read configuration requires a new explicit preview before replacing points.
watch([text, mode], () => { preview.value = null; applied.value = ''; }, { flush: 'sync' });
watch(() => [props.values, props.schema], () => { preview.value = null; }, { deep: true, flush: 'sync' });

function setMode(value: ModbusImportMode) { mode.value = value; }
function fillExample() {
  const base = mode.value === 'manual' ? (props.values.registerType === 'InputRegister' ? 30001 : 40001) : 0;
  text.value = `${t('protocols.common.exampleHeader')}\n${base}\ttemperature\tint16be\t0.1\t0\t\n${base + 1}\tpressure\tuint16be\t0.01\t0\t`;
}
function inspect() {
  if (props.disabled) return;
  applied.value = '';
  preview.value = previewModbusPointImport(text.value, mode.value, props.values, props.schema);
}
function apply() {
  if (props.disabled || !canApply.value || !preview.value) return;
  const count = preview.value.rows.length;
  const updated = applyModbusPointImport(props.values, preview.value);
  preview.value = null;
  emit('update:values', updated);
  applied.value = t('protocols.modbus.import.applied', { count });
}
</script>

<template>
  <details class="point-import">
    <summary>{{ t('protocols.common.importSummary') }}</summary>
    <div class="import-body">
      <p class="hint">{{ t('protocols.modbus.import.intro', { max: maxPoints }) }}</p>
      <NFormItem :label="t('protocols.modbus.import.modeLabel')" class="mode-field">
        <div class="field-content">
          <NSelect :value="mode" :options="modes" :disabled="disabled"
            :aria-label="t('protocols.modbus.import.modeAria')" @update:value="setMode" />
          <p class="hint">{{ modeHint }}</p>
        </div>
      </NFormItem>
      <NFormItem :label="t('protocols.modbus.import.pasteLabel')" class="text-field">
        <div class="field-content">
          <NInput v-model:value="text" type="textarea" :disabled="disabled"
            :input-props="{ 'aria-label': t('protocols.modbus.import.pasteAria') }" :autosize="{ minRows: 5, maxRows: 9 }"
            placeholder="source,property,dataType,scale,offset&#10;0,temperature,int16be,0.1,0&#10;1,pressure,uint16be,0.01,0" />
          <p class="hint">{{ t('protocols.modbus.import.columnsHint') }}</p>
        </div>
      </NFormItem>
      <details class="type-reference">
        <summary>{{ t('protocols.modbus.import.typesTitle') }}</summary>
        <p class="hint">{{ MODBUS_IMPORT_TYPES.join(t('common.listSeparator')) }}</p>
        <p class="hint">{{ t('protocols.modbus.import.typesHint') }}</p>
      </details>
      <div class="actions">
        <NButton size="small" :disabled="disabled" @click="fillExample">{{ t('protocols.common.fillExample') }}</NButton>
        <NButton size="small" type="primary" secondary :disabled="disabled || !text.trim()" @click="inspect">{{ t('protocols.common.previewImport') }}</NButton>
      </div>
      <NAlert v-if="preview?.issues.length" type="error" :bordered="false" class="result" :title="t('protocols.modbus.import.issuesTitle')">
        <ul><li v-for="(issue, index) in preview.issues" :key="index">{{ issue }}</li></ul>
        <p>{{ t('protocols.modbus.import.fixAndRetry') }}</p>
      </NAlert>
      <template v-if="preview?.rows.length">
        <p class="preview-heading">{{ t(canApply ? 'protocols.modbus.import.previewReady' : 'protocols.modbus.import.previewPartial', { count: preview.rows.length }) }}</p>
        <div class="preview-table" role="region" :aria-label="t('protocols.modbus.import.previewLabel')" tabindex="0">
          <NTable size="small" :single-line="false">
            <thead><tr><th>{{ t('protocols.common.column.line') }}</th><th>{{ t('protocols.common.column.service') }}</th><th>{{ t('protocols.modbus.import.column.enteredAddress') }}</th><th>{{ t('protocols.common.column.protocolAddress') }}</th><th>{{ t('protocols.modbus.import.column.relativeOffset') }}</th><th>{{ t('protocols.common.column.propertyCode') }}</th><th>{{ t('protocols.common.column.dataType') }}</th><th>{{ t('protocols.common.column.scale') }}</th><th>{{ t('protocols.common.column.offset') }}</th></tr></thead>
            <tbody><tr v-for="{ value: row } in visible.items" :key="row.line">
              <td>{{ row.line }}</td><td>{{ row.point.serviceCode || values.serviceCode || t('protocols.common.defaultServicePending') }}</td><td>{{ row.enteredAddress }}</td><td>{{ row.protocolAddress }}</td>
              <td>{{ row.point.source }}</td><td>{{ row.point.property }}</td><td>{{ row.point.dataType }}</td>
              <td>{{ row.point.scale }}</td><td>{{ row.point.offset }}</td>
            </tr></tbody>
          </NTable>
        </div>
        <div v-if="visible.pageCount > 1" class="pagination">
          <span class="hint">{{ t('protocols.common.pageRange', { start: visible.start + 1, end: visible.end, total: preview.rows.length }) }}</span>
          <NPagination v-model:page="page" :page-count="visible.pageCount" :page-slot="5" size="small" :aria-label="t('protocols.modbus.import.paginationLabel')" />
        </div>
      </template>
      <div v-if="canApply && preview" class="confirm-import">
        <p><I18nText :k="mode === 'relative' ? 'protocols.modbus.import.confirmKeep' : 'protocols.modbus.import.confirmSet'" :params="{ existing: existingCount }">
          <template #address><b>{{ preview.address }}</b></template>
          <template #quantity><b>{{ preview.quantity }}</b></template>
        </I18nText></p>
        <p v-if="batches > 1" class="hint">{{ t('protocols.modbus.import.batches', { batches, size: MODBUS_READ_BATCH_SIZE }) }}</p>
        <NAlert v-if="preview.unusedRegisters > 0" type="warning" :bordered="false" class="result">
          {{ t('protocols.modbus.import.unused', { count: preview.unusedRegisters }) }}
        </NAlert>
        <NButton size="small" type="primary" :disabled="disabled" @click="apply">{{ t('protocols.common.replaceCount', { count: preview.rows.length }) }}</NButton>
      </div>
      <NAlert v-if="applied" type="success" :bordered="false" class="result">{{ applied }}</NAlert>
    </div>
  </details>
</template>

<style scoped>
.point-import { min-width: 0; border: 1px solid var(--border); border-radius: var(--rs); margin-bottom: 16px; }
.point-import > summary { padding: 12px; cursor: pointer; font-weight: 600; }
.import-body { padding: 0 12px 12px; min-width: 0; }
.field-content { min-width: 0; width: 100%; }
.hint { color: var(--text-2); font-size: var(--fs-xs); margin: 6px 0 12px; overflow-wrap: anywhere; }
.mode-field, .text-field { margin-bottom: 0; }
.type-reference { font-size: var(--fs-xs); margin-bottom: 12px; }
.type-reference summary { cursor: pointer; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; }
.result { margin-top: 12px; overflow-wrap: anywhere; }
.result ul { margin: 0; padding-left: 20px; }
.result p { margin: 8px 0 0; }
.preview-heading { font-weight: 600; margin: 16px 0 8px; }
.preview-table { width: 100%; overflow-x: auto; max-height: 320px; }
.preview-table table { min-width: 720px; }
.preview-table th, .preview-table td { white-space: nowrap; }
.pagination { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin: 12px 0; }
.confirm-import { margin-top: 12px; }
.confirm-import p { margin: 0 0 12px; }
.confirm-import .result { margin-bottom: 12px; }
@media (max-width: 560px) {
  .import-body { padding: 0 8px 12px; }
  .actions > * { flex: 1 1 auto; }
}
</style>
