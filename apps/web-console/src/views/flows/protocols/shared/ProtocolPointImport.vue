<script setup lang="ts">
import {computed,ref,watch} from 'vue';
import {NAlert,NButton,NInput,NTable,NPagination} from 'naive-ui';
import type {TemplateParameter} from '../../../../api/types';
import {previewPointImport,applyPointImport,type PointImportPreview} from './point-import';
import { paginateRows, tableRowLimit } from '../../components/table-pagination';
import { t } from '../../../../i18n/index.ts';
const props=defineProps<{schema:TemplateParameter;values:Record<string,unknown>;disabled?:boolean}>();
const emit=defineEmits<{'update:values':[values:Record<string,unknown>]}>();
const text=ref(''),preview=ref<PointImportPreview|null>(null),applied=ref('');
const page=ref(1);
const visible=computed(()=>paginateRows(preview.value?.rows??[],page.value));
const maxPoints=computed(()=>tableRowLimit(props.schema));
watch(preview,()=>{page.value=1;});
const types=computed(()=>props.schema.columns?.find(c=>c.key==='dataType')?.options??[]);
const sourceLabel=computed(()=>props.schema.columns?.find(c=>c.key==='source')?.label??t('protocols.pointImport.sourceFallback'));
const canApply=computed(()=>preview.value&&preview.value.rows.length>0&&!preview.value.issues.length);
watch(text,()=>{preview.value=null;applied.value='';});
watch(()=>[props.values,props.schema],()=>{preview.value=null;},{deep:true,flush:'sync'});
function example(){
  const point=(props.schema.default as Record<string,unknown>[]|undefined)?.[0];
  const source=props.values.format==='binary'?'0':String(point?.source??'temperature');
  const type=props.values.format==='binary'?types.value.find(o=>String(o.value).includes('16'))?.value:point?.dataType;
  text.value=`${t('protocols.common.exampleHeader')}\n${source}\ttemperature\t${type??types.value[0]?.value??'number'}\t1\t0\t`;
}
function inspect(){if(!props.disabled){applied.value='';preview.value=previewPointImport(text.value,props.schema,props.values);}}
function apply(){if(props.disabled||!canApply.value||!preview.value)return;const count=preview.value.rows.length;emit('update:values',applyPointImport(props.values,preview.value));preview.value=null;applied.value=t('protocols.pointImport.applied',{count});}
</script>
<template>
  <details class="point-import">
    <summary>{{ t('protocols.common.importSummary') }}</summary>
    <div class="body">
      <p>{{ t('protocols.pointImport.intro', { source: sourceLabel, max: maxPoints }) }}</p>
      <NInput v-model:value="text" type="textarea" :disabled="disabled" :input-props="{'aria-label':t('protocols.pointImport.pasteLabel')}" :autosize="{minRows:4,maxRows:9}" placeholder="source,property,dataType,scale,offset,serviceCode" />
      <p v-if="sourceLabel.includes('PLC')" class="hint">{{ t('protocols.pointImport.plcHint') }}</p>
      <p class="hint">{{ t('protocols.pointImport.serviceHint') }}</p>
      <details><summary>{{ t('protocols.pointImport.typesTitle') }}</summary><p>{{ types.map(o=>t('protocols.pointImport.typeItem',{value:String(o.value),label:o.label})).join(t('common.listSeparator')) }}</p></details>
      <div class="actions"><NButton size="small" :disabled="disabled" @click="example">{{ t('protocols.common.fillExample') }}</NButton><NButton size="small" type="primary" secondary :disabled="disabled||!text.trim()" @click="inspect">{{ t('protocols.common.previewImport') }}</NButton></div>
      <NAlert v-if="preview?.issues.length" type="error" :bordered="false"><ul><li v-for="issue in preview.issues" :key="issue">{{ issue }}</li></ul><p>{{ t('protocols.pointImport.fixAndRetry') }}</p></NAlert>
      <template v-if="preview?.rows.length">
        <div class="table" role="region" :aria-label="t('protocols.pointImport.previewLabel')" tabindex="0"><NTable size="small"><thead><tr><th>{{ t('protocols.common.column.line') }}</th><th>{{ t('protocols.common.column.service') }}</th><th>{{ sourceLabel }}</th><th>{{ t('protocols.common.column.propertyCode') }}</th><th>{{ t('protocols.common.column.type') }}</th><th>{{ t('protocols.common.column.scale') }}</th><th>{{ t('protocols.common.column.offset') }}</th></tr></thead><tbody><tr v-for="{ value: row } in visible.items" :key="row.line"><td>{{ row.line }}</td><td>{{ row.point.serviceCode || values.serviceCode || t('protocols.common.defaultServicePending') }}</td><td>{{ row.point.source }}</td><td>{{ row.point.property }}</td><td>{{ row.point.dataType }}</td><td>{{ row.point.scale }}</td><td>{{ row.point.offset }}</td></tr></tbody></NTable></div>
        <div v-if="visible.pageCount > 1" class="pagination"><span class="hint">{{ t('protocols.common.pageRange', { start: visible.start + 1, end: visible.end, total: preview.rows.length }) }}</span><NPagination v-model:page="page" :page-count="visible.pageCount" :page-slot="5" size="small" :aria-label="t('protocols.pointImport.paginationLabel')" /></div>
        <p class="hint">{{ t('protocols.pointImport.formatOnly') }}</p>
        <NButton v-if="canApply" size="small" type="primary" :disabled="disabled" @click="apply">{{ t('protocols.common.replaceCount', { count: preview.rows.length }) }}</NButton>
      </template>
      <NAlert v-if="applied" type="success" :bordered="false">{{ applied }}</NAlert>
    </div>
  </details>
</template>
<style scoped>
.point-import { min-width:0;border:1px solid var(--border);border-radius:var(--rs);margin-bottom:16px;overflow-wrap:anywhere; }
.point-import>summary { padding:12px;font-weight:600;cursor:pointer; }
.body { padding:0 12px 12px; } p {font-size:var(--fs-xs);margin:8px 0 12px;}.hint{color:var(--text-2);}
.pagination {display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin:8px 0;}
summary {cursor:pointer;}.actions {display:flex;flex-wrap:wrap;gap:8px;margin:12px 0;}.table{overflow:auto;max-height:320px;margin:12px 0;}.table table{min-width:640px;}ul{padding-left:20px;margin:0;}
</style>
