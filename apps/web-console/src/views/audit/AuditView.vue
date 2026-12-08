<script setup lang="ts">
import { computed, ref, reactive, onMounted, onBeforeUnmount } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { NCard, NInput, NSelect, NDatePicker, NButton, NSpace, NAlert, NSpin, NEmpty, NTag, useMessage } from 'naive-ui';
import RefreshButton from '../../components/RefreshButton.vue';
import { auditApi, type AuditFilter, type AuditPage } from '../../api/audit-api';
import { ApiError } from '../../api/client';
import { createRefreshTask } from '../../api/refresh-task';
import { actionLabel, moduleLabel, moduleOptions, resultLabel, sourceLabel, sourceOptions, stateOptions, timeLabel } from './audit-format';
import { t } from '../../i18n/index.ts';
import AuditDetailDrawer from './AuditDetailDrawer.vue';
const route = useRoute();
const router = useRouter(), message = useMessage(), task = createRefreshTask();
const modules = computed(moduleOptions), states = computed(stateOptions), sources = computed(sourceOptions);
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
      const reason = e instanceof Error ? e.message : t('audit.list.loadFailed');
      error.value = result.value ? t('audit.list.loadFailedKept', { message: reason }) : reason;
    } finally { if (current()) loading.value = false; }
  });
}
const advancedCount = computed(() => [filters.instanceId, filters.source, filters.action].filter(Boolean).length);
const showMore = ref(false);
function search() { void load(filterValue(), undefined, []); }
/** 只看 Agent：AI 客户端经 MCP 的调用单独成一类来源，一键切换，不必展开更多筛选 */
const agentOnly = computed(() => filters.source === 'agent');
function toggleAgent() { filters.source = agentOnly.value ? null : 'agent'; search(); }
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
    setTimeout(() => URL.revokeObjectURL(url), 1000); message.success(t('audit.list.exported'));
  } catch (e) { if (!disposed) message.error(e instanceof Error ? e.message : t('audit.list.exportFailed')); }
  finally { if (!disposed) exporting.value = false; }
}
onMounted(() => {
  if (typeof route.query.record === 'string' && /^operation-[a-f0-9-]{36}$|^event-[1-9][0-9]{0,18}$/.test(route.query.record)) selected.value = route.query.record;
  if (typeof route.query.source === 'string' && sources.value.some(o => o.value === route.query.source)) filters.source = route.query.source;
  void load(filterValue());
});
onBeforeUnmount(() => { disposed = true; task.dispose(); });
</script>
<template>
  <div class="page">
    <div class="bar"><h2>{{ t('audit.title') }}</h2>
      <NSpace><RefreshButton :loading="loading" :label="t('audit.list.refresh')" @click="load()" /><NButton :loading="exporting" :disabled="!result||loading" @click="download">{{ t('audit.list.export') }}</NButton></NSpace>
    </div>
    <!-- 常用的四项放一行；实例 ID、来源、操作编码收进“更多筛选”，有值时自动展开，避免条件被藏起来 -->
    <form class="filter-bar" :aria-busy="loading" @submit.prevent="search">
      <NDatePicker v-model:value="range" type="datetimerange" clearable class="f-range" :disabled="loading" :start-placeholder="t('audit.filter.startTime')" :end-placeholder="t('audit.filter.endTime')" />
      <NInput v-model:value="filters.actor" :placeholder="t('audit.filter.actorPlaceholder')" clearable :disabled="loading" :input-props="{ 'aria-label': t('audit.filter.actor') }" @keyup.enter="search" />
      <NSelect v-model:value="filters.module" :options="modules" :placeholder="t('audit.filter.allModules')" clearable :disabled="loading" :aria-label="t('audit.filter.module')" />
      <NSelect v-model:value="filters.state" :options="states" :placeholder="t('audit.filter.allResults')" clearable :disabled="loading" :aria-label="t('audit.filter.result')" />
      <div class="f-actions">
        <NButton secondary :type="agentOnly ? 'primary' : 'default'" :disabled="loading" :aria-pressed="agentOnly" @click="toggleAgent">{{ t('audit.filter.agentOnly') }}</NButton>
        <NButton quaternary :disabled="loading" @click="showMore = !showMore">{{ showMore ? t('audit.filter.collapse') : t('audit.filter.more') }}<span v-if="advancedCount && !showMore" class="f-count">{{ advancedCount }}</span></NButton>
        <NButton :disabled="loading" @click="reset">{{ t('common.reset') }}</NButton>
        <NButton type="primary" attr-type="submit" :loading="loading">{{ t('audit.filter.query') }}</NButton>
      </div>
      <template v-if="showMore">
        <NInput v-model:value="filters.instanceId" :placeholder="t('audit.filter.instanceIdPlaceholder')" clearable :disabled="loading" :input-props="{ 'aria-label': t('audit.filter.instanceId') }" @keyup.enter="search" />
        <NSelect v-model:value="filters.source" :options="sources" :placeholder="t('audit.filter.allSources')" clearable :disabled="loading" :aria-label="t('audit.filter.source')" />
        <NInput v-model:value="filters.action" :placeholder="t('audit.filter.actionPlaceholder')" clearable :disabled="loading" :input-props="{ 'aria-label': t('audit.filter.action') }" @keyup.enter="search" />
      </template>
    </form>
    <NAlert v-if="error" type="error" :bordered="false">{{ error }}</NAlert>
    <NCard :bordered="false" :title="t('audit.list.records')">
      <template #header-extra><span class="hint">{{ updatedAt ? t('audit.list.updatedAt', { time: timeLabel(updatedAt) }) : t('audit.list.reading') }}</span></template>
      <p class="hint">{{ t('audit.list.hint') }}</p>
      <NSpin :show="loading">
        <NEmpty v-if="result&&!result.items.length&&!error" :description="t('audit.list.empty')" />
        <div v-if="result?.items.length" class="table-scroll">
          <table><thead><tr><th>{{ t('audit.columns.time') }}</th><th>{{ t('audit.columns.actorSource') }}</th><th>{{ t('audit.columns.moduleAction') }}</th><th>{{ t('audit.columns.target') }}</th><th>{{ t('audit.columns.result') }}</th><th>{{ t('common.details') }}</th></tr></thead>
            <tbody><tr v-for="item in result.items" :key="item.id">
              <td>{{ timeLabel(item.at) }}</td><td>{{ item.actor }}<small>{{ sourceLabel(item.source) }}</small></td>
              <td>{{ moduleLabel(item.module) }}<small>{{ actionLabel(item.action) }}</small></td>
              <td>{{ item.instanceId || item.target || '—' }}</td>
              <td><NTag size="small" :type="item.state==='ok'?'success':item.state==='fail'?'error':item.state==='unknown'?'warning':'default'">{{ resultLabel(item.state) }}</NTag></td>
              <td><NButton size="small" text type="primary" :aria-label="t('audit.list.viewDetailsAria', { actor: item.actor, action: actionLabel(item.action) })" @click="selected=item.id">{{ t('audit.list.viewDetails') }}</NButton></td>
            </tr></tbody>
          </table>
        </div>
      </NSpin>
      <NSpace v-if="result" class="pagination" justify="end" align="center"><span class="hint">{{ t('audit.list.page', { page: previous.length+1 }) }}</span><NButton :disabled="loading||!previous.length" @click="previousPage">{{ t('audit.list.previousPage') }}</NButton><NButton :disabled="loading||!result.nextCursor" @click="nextPage">{{ t('audit.list.nextPage') }}</NButton></NSpace>
    </NCard>
    <AuditDetailDrawer :id="selected" @close="selected=null" />
  </div>
</template>
<style scoped>
.page{display:flex;flex-direction:column;gap:16px}.bar{display:flex;justify-content:space-between;gap:16px;align-items:center;flex-wrap:wrap}h2{margin:0;font-size:var(--fs-xl)}.bar p,.hint,small{color:var(--muted);font-size:var(--fs-xs)}.bar p{margin:6px 0 0}.filter-bar{display:grid;grid-template-columns:minmax(300px,1.6fr) repeat(3,minmax(140px,1fr)) auto;gap:12px;align-items:center}.f-actions{display:flex;gap:8px;justify-content:flex-end}.f-count{margin-left:6px;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--l-primary);color:var(--primary);font-size:var(--fs-xs);line-height:18px}.table-scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:var(--fs-sm);min-width:800px}th,td{text-align:left;padding:12px;border-bottom:1px solid var(--border);max-width:260px;overflow-wrap:anywhere}small{display:block;margin-top:4px}.pagination{margin-top:16px}@media(max-width:1240px){.filter-bar{grid-template-columns:repeat(2,minmax(0,1fr))}.f-range{grid-column:1/-1}.f-actions{grid-column:1/-1}}@media(max-width:500px){.filter-bar{grid-template-columns:1fr}}
</style>
