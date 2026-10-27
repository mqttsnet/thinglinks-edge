<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { NAlert, NButton, NInput, NTable, NPagination } from 'naive-ui';
import { previewSparsePointImport, type SparsePointImport } from './sparse-point-import';
import { paginateRows } from '../../components/table-pagination';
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
  emit('update:values', { ...props.values, points }); applied.value = `已导入 ${points.length} 个点位，请核对采集参数和云端映射。`;
}
</script>
<template>
  <details class="import"><summary>从 Excel / CSV 导入点表</summary><div class="body">
    <p class="hint">最多 300 个点位，地址使用零基绝对地址。先预览，再确认替换当前点表。</p>
    <NInput v-model:value="text" type="textarea" :disabled="disabled" :autosize="{ minRows: 5, maxRows: 10 }" :input-props="{ 'aria-label': '粘贴复杂 Modbus 点表' }"
      placeholder="source,property,dataType,scale,offset,serviceCode,functionCode,unitId,pollInterval" />
    <p class="hint">前五列必需，后四列可选，列顺序不限。功能码留空为 3；站号、周期（秒）、服务留空继承默认值。FC1 / FC2 使用 boolean，倍率 1、偏移 0。</p>
    <div class="actions"><NButton size="small" :disabled="disabled" @click="example">填入示例点表</NButton><NButton size="small" type="primary" secondary :disabled="disabled || !text.trim()" @click="inspect">预览导入</NButton></div>
    <NAlert v-if="result?.issues.length" type="error" :bordered="false" class="notice"><ul><li v-for="issue in result.issues" :key="issue">{{ issue }}</li></ul>当前点表已保留。</NAlert>
    <template v-if="result?.points.length"><div class="table" role="region" aria-label="复杂点表导入预览" tabindex="0"><NTable size="small"><thead><tr><th>绝对地址</th><th>功能码</th><th>站号</th><th>周期/秒</th><th>属性</th><th>类型</th><th>服务</th></tr></thead>
      <tbody><tr v-for="{ value: row, index } in preview.items" :key="index"><td>{{ row.source }}</td><td>FC{{ row.functionCode }}</td><td>{{ row.unitId ?? '继承' }}</td><td>{{ row.pollInterval ?? '继承' }}</td><td>{{ row.property }}</td><td>{{ row.dataType }}</td><td>{{ row.serviceCode || '继承' }}</td></tr></tbody></NTable></div>
      <NPagination v-if="preview.pageCount > 1" v-model:page="page" :page-count="preview.pageCount" :page-slot="5" size="small" aria-label="复杂点表预览分页" />
      <NButton v-if="!result.issues.length" class="notice" type="primary" size="small" :disabled="disabled" @click="apply">确认替换 {{ result.points.length }} 个点位</NButton></template>
    <NAlert v-if="applied" type="success" :bordered="false" class="notice">{{ applied }}</NAlert>
  </div></details>
</template>
<style scoped>
.import{border:1px solid var(--border);border-radius:var(--rs);margin-bottom:16px}.import>summary{padding:12px;cursor:pointer;font-weight:600}.body{padding:0 12px 12px;min-width:0}.hint{font-size:12px;color:var(--text-2);overflow-wrap:anywhere}.actions{display:flex;flex-wrap:wrap;gap:8px}.notice,.table{margin-top:12px}.table{overflow:auto;max-height:320px;margin-bottom:12px}.table table{min-width:640px}ul{padding-left:20px;margin:0}
</style>
