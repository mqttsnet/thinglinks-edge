<script setup lang="ts">
import { ref, reactive, onMounted, onBeforeUnmount } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { NCard, NForm, NFormItem, NInput, NSelect, NDatePicker, NButton, NSpace, NAlert, NSpin, NEmpty, NTag, useMessage } from 'naive-ui';
import RefreshButton from '../../components/RefreshButton.vue';
import { auditApi, type AuditFilter, type AuditPage } from '../../api/audit-api';
import { ApiError } from '../../api/client';
import { createRefreshTask } from '../../api/refresh-task';
import { actionLabel, moduleLabel, modules, resultLabel, sourceLabel, sources, states, timeLabel } from './audit-format';
import AuditDetailDrawer from './AuditDetailDrawer.vue';
const route = useRoute();
const router = useRouter(), message = useMessage(), task = createRefreshTask();
const filters = reactive({ actor: '', instanceId: '', action: '', module: null as string | null, state: null as string | null, source: null as string | null });
const range = ref<[number, number] | null>(null), result = ref<AuditPage | null>(null);
const loading = ref(false), exporting = ref(false), error = ref(''), selected = ref<string | null>(null);
const activeFilter = ref<AuditFilter>({}), cursor = ref<string | undefined>(), previous = ref<Array<string | undefined>>([]), updatedAt = ref('');
let disposed = false;
function filterValue(): AuditFilter {
  return Object.fromEntries(Object.entries({ ...filters, ...(range.value ? { from: new Date(range.value[0]).toISOString(), to: new Date(range.value[1]).toISOString() } : {}) }).filter(([, value]) => typeof value === 'string' && value !== ''));
}
async function load(filter = activeFilter.value, next = cursor.value, history = previous.value) {
  if (loading.value) return;
  loading.value = true; error.value = '';
  await task.run(async current => {
    try {
      const data = await auditApi.list(filter, next);
      if (!current()) return;
      result.value = data; activeFilter.value = { ...filter }; cursor.value = next; previous.value = [...history]; updatedAt.value = new Date().toISOString();
    } catch (e) {
      if (!current()) return;
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) { result.value = null; selected.value = null; }
      if (e instanceof ApiError && e.status === 401) { await router.replace({ name: 'login', query: { redirect: '/audit' } }); return; }
      error.value = (e instanceof Error ? e.message : '读取审计日志失败') + (result.value ? '；当前保留上次查询结果，本次筛选尚未生效。' : '');
    } finally { if (current()) loading.value = false; }
  });
}
function search() { void load(filterValue(), undefined, []); }
function reset() { Object.assign(filters, { actor: '', instanceId: '', action: '', module: null, state: null, source: null }); range.value = null; void load({}, undefined, []); }
function nextPage() { if (result.value?.nextCursor) void load(activeFilter.value, result.value.nextCursor, [...previous.value, cursor.value]); }
function previousPage() { const history = [...previous.value]; const next = history.pop(); void load(activeFilter.value, next, history); }
async function download() {
  if (exporting.value || !result.value) return;
  exporting.value = true;
  try {
    const csv = await auditApi.export(activeFilter.value); if (disposed) return;
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'edge-audit.csv'; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000); message.success('审计日志已导出，导出操作也会留痕');
  } catch (e) { if (!disposed) message.error(e instanceof Error ? e.message : '导出失败'); }
  finally { if (!disposed) exporting.value = false; }
}
onMounted(() => {
  if (typeof route.query.record === 'string' && /^operation-[a-f0-9-]{36}$|^event-[1-9][0-9]{0,18}$/.test(route.query.record)) selected.value = route.query.record;
  void load();
});
onBeforeUnmount(() => { disposed = true; task.dispose(); });
</script>
<template>
  <div class="page">
    <div class="bar"><div><h2>审计日志</h2><p>追溯谁在何时修改了什么，以及操作是否完成</p></div>
      <NSpace><RefreshButton :loading="loading" label="刷新审计日志" @click="load()" /><NButton :loading="exporting" :disabled="!result||loading" @click="download">导出当前筛选</NButton></NSpace>
    </div>
    <NCard :bordered="false">
      <NForm label-placement="top" :disabled="loading" @submit.prevent="search">
        <div class="filters">
          <NFormItem label="时间范围"><NDatePicker v-model:value="range" type="datetimerange" clearable /></NFormItem>
          <NFormItem label="操作人"><NInput v-model:value="filters.actor" placeholder="完整用户名" clearable @keyup.enter="search" /></NFormItem>
          <NFormItem label="模块"><NSelect v-model:value="filters.module" :options="modules" placeholder="全部模块" clearable /></NFormItem>
          <NFormItem label="实例 ID"><NInput v-model:value="filters.instanceId" placeholder="完整实例 ID" clearable @keyup.enter="search" /></NFormItem>
          <NFormItem label="结果"><NSelect v-model:value="filters.state" :options="states" placeholder="全部结果" clearable /></NFormItem>
          <NFormItem label="来源"><NSelect v-model:value="filters.source" :options="sources" placeholder="全部来源" clearable /></NFormItem>
          <NFormItem label="操作编码"><NInput v-model:value="filters.action" placeholder="可选，完整操作编码" clearable @keyup.enter="search" /></NFormItem>
        </div>
        <NSpace justify="end"><NButton :disabled="loading" @click="reset">重置</NButton><NButton type="primary" :loading="loading" @click="search">查询</NButton></NSpace>
      </NForm>
    </NCard>
    <NAlert v-if="error" type="error" :bordered="false">{{ error }}</NAlert>
    <NCard :bordered="false" title="操作记录">
      <template #header-extra><span class="hint">{{ updatedAt ? `更新于 ${timeLabel(updatedAt)}` : '正在读取' }}</span></template>
      <p class="hint">每页 50 条；导出使用已查询的筛选条件，最多 2000 条。历史记录可能缺少来源或字段差异。日志只读，保留策略在系统设置中管理。</p>
      <NSpin :show="loading">
        <NEmpty v-if="result&&!result.items.length&&!error" description="当前筛选条件下没有审计记录" />
        <div v-if="result?.items.length" class="table-scroll">
          <table><thead><tr><th>时间</th><th>操作人 / 来源</th><th>模块 / 操作</th><th>目标</th><th>结果</th><th>详情</th></tr></thead>
            <tbody><tr v-for="item in result.items" :key="item.id">
              <td>{{ timeLabel(item.at) }}</td><td>{{ item.actor }}<small>{{ sourceLabel(item.source) }}</small></td>
              <td>{{ moduleLabel(item.module) }}<small>{{ actionLabel(item.action) }}</small></td>
              <td>{{ item.instanceId || item.target || '—' }}</td>
              <td><NTag size="small" :type="item.state==='ok'?'success':item.state==='fail'?'error':item.state==='unknown'?'warning':'default'">{{ resultLabel(item.state) }}</NTag></td>
              <td><NButton size="small" secondary type="primary" :aria-label="`查看${item.actor}的${actionLabel(item.action)}详情`" @click="selected=item.id">查看详情</NButton></td>
            </tr></tbody>
          </table>
        </div>
      </NSpin>
      <NSpace v-if="result" class="pagination" justify="end" align="center"><span class="hint">第 {{ previous.length+1 }} 页</span><NButton :disabled="loading||!previous.length" @click="previousPage">上一页</NButton><NButton :disabled="loading||!result.nextCursor" @click="nextPage">下一页</NButton></NSpace>
    </NCard>
    <AuditDetailDrawer :id="selected" @close="selected=null" />
  </div>
</template>
<style scoped>
.page{display:flex;flex-direction:column;gap:16px}.bar{display:flex;justify-content:space-between;gap:16px;align-items:center;flex-wrap:wrap}h2{margin:0;color:var(--primary);font-size:23px}.bar p,.hint,small{color:var(--muted);font-size:12px}.bar p{margin:6px 0 0}.filters{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0 16px}.filters > :first-child{grid-column:span 2}.table-scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:13px;min-width:800px}th,td{text-align:left;padding:12px;border-bottom:1px solid var(--border);max-width:260px;overflow-wrap:anywhere}small{display:block;margin-top:4px}.pagination{margin-top:16px}@media(max-width:800px){.filters{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:500px){.filters{grid-template-columns:1fr}.filters > :first-child{grid-column:auto}}
</style>
