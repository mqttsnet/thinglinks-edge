<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { NAlert, NButton, NInput, NTable, NPagination } from 'naive-ui';
import { previewSparsePointImport, type SparsePointImport } from './sparse-point-import';
import { paginateRows } from '../../components/table-pagination';
import { t } from '../../../../i18n/index.ts';
const props = defineProps<{ values: Record<string, unknown>; disabled?: boolean }>();
const emit = defineEmits<{ 'update:values': [values: Record<string, unknown>] }>();
const text = ref(''), result = ref<SparsePointImport | null>(null), applied = ref(''), page = ref(1);
const preview = computed(() => paginateRows(result.value?.points ?? [], page.value));
watch(text, () => { result.value = null; applied.value = ''; });
watch(() => props.values, () => { result.value = null; }, { deep: true, flush: 'sync' });
function example() { text.value = 'source,property,dataType,scale,offset,serviceCode,functionCode,unitId,pollInterval\n0,temperature,int16be,0.1,0,,3,,\n500,pressure,float32be,1,0,,4,,10\n20,alarm,boolean,1,0,,2,2,1'; }
function inspect() { if (!props.disabled) { result.value = previewSparsePointImport(text.value, String(props.values.serviceCode ?? '')); page.value = 1; applied.value = ''; } }
function apply() {
  if (props.disabled || !result.value?.points.length || result.value.issues.length) return;
  const points = result.value.points.map(point => ({ ...point })); result.value = null;
  emit('update:values', { ...props.values, points }); applied.value = t('protocols.modbus.sparse.applied', { count: points.length });
}
</script>
<template>
  <details class="import"><summary>{{ t('protocols.common.importSummary') }}</summary><div class="body">
    <p class="hint">{{ t('protocols.modbus.sparse.intro') }}</p>
    <NInput v-model:value="text" type="textarea" :disabled="disabled" :autosize="{ minRows: 5, maxRows: 10 }" :input-props="{ 'aria-label': t('protocols.modbus.sparse.pasteLabel') }"
      placeholder="source,property,dataType,scale,offset,serviceCode,functionCode,unitId,pollInterval" />
    <p class="hint">{{ t('protocols.modbus.sparse.columnsHint') }}</p>
    <div class="actions"><NButton size="small" :disabled="disabled" @click="example">{{ t('protocols.common.fillExample') }}</NButton><NButton size="small" type="primary" secondary :disabled="disabled || !text.trim()" @click="inspect">{{ t('protocols.common.previewImport') }}</NButton></div>
    <NAlert v-if="result?.issues.length" type="error" :bordered="false" class="notice"><ul><li v-for="issue in result.issues" :key="issue">{{ issue }}</li></ul>{{ t('protocols.common.currentKept') }}</NAlert>
    <template v-if="result?.points.length"><div class="table" role="region" :aria-label="t('protocols.modbus.sparse.previewLabel')" tabindex="0"><NTable size="small"><thead><tr><th>{{ t('protocols.modbus.sparse.column.absoluteAddress') }}</th><th>{{ t('protocols.modbus.sparse.column.functionCode') }}</th><th>{{ t('protocols.modbus.sparse.column.unitId') }}</th><th>{{ t('protocols.modbus.sparse.column.interval') }}</th><th>{{ t('protocols.common.column.property') }}</th><th>{{ t('protocols.common.column.type') }}</th><th>{{ t('protocols.common.column.service') }}</th></tr></thead>
      <tbody><tr v-for="{ value: row, index } in preview.items" :key="index"><td>{{ row.source }}</td><td>FC{{ row.functionCode }}</td><td>{{ row.unitId ?? t('protocols.modbus.sparse.inherited') }}</td><td>{{ row.pollInterval ?? t('protocols.modbus.sparse.inherited') }}</td><td>{{ row.property }}</td><td>{{ row.dataType }}</td><td>{{ row.serviceCode || t('protocols.modbus.sparse.inherited') }}</td></tr></tbody></NTable></div>
      <NPagination v-if="preview.pageCount > 1" v-model:page="page" :page-count="preview.pageCount" :page-slot="5" size="small" :aria-label="t('protocols.modbus.sparse.paginationLabel')" />
      <NButton v-if="!result.issues.length" class="notice" type="primary" size="small" :disabled="disabled" @click="apply">{{ t('protocols.common.replaceCount', { count: result.points.length }) }}</NButton></template>
    <NAlert v-if="applied" type="success" :bordered="false" class="notice">{{ applied }}</NAlert>
  </div></details>
</template>
<style scoped>
.import{border:1px solid var(--border);border-radius:var(--rs);margin-bottom:16px}.import>summary{padding:12px;cursor:pointer;font-weight:600}.body{padding:0 12px 12px;min-width:0}.hint{font-size:var(--fs-xs);color:var(--text-2);overflow-wrap:anywhere}.actions{display:flex;flex-wrap:wrap;gap:8px}.notice,.table{margin-top:12px}.table{overflow:auto;max-height:320px;margin-bottom:12px}.table table{min-width:640px}ul{padding-left:20px;margin:0}
</style>
