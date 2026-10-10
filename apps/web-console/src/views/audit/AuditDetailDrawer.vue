<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue';
import { NButton, NDrawer, NDrawerContent, NDescriptions, NDescriptionsItem, NAlert, NSpin, NEmpty, NCollapse, NCollapseItem } from 'naive-ui';
import { auditApi, type AuditDetail } from '../../api/audit-api';
import { ApiError } from '../../api/client';
import RefreshButton from '../../components/RefreshButton.vue';
import { actionLabel, changesFrom, sensitiveChangesFrom, moduleLabel, resultLabel, sourceLabel, timeLabel } from './audit-format';
const props = defineProps<{ id: string | null }>();
const emit = defineEmits<{ close: [] }>();
const detail = ref<AuditDetail | null>(null), loading = ref(false), error = ref('');
let generation = 0;
async function load() {
  if (!props.id) return;
  const ticket = ++generation; loading.value = true; error.value = '';
  try { const result = await auditApi.detail(props.id); if (ticket === generation) detail.value = result; }
  catch (e) { if (ticket === generation) { if (e instanceof ApiError && (e.status === 401 || e.status === 403)) detail.value = null; error.value = e instanceof Error ? e.message : '读取详情失败'; } }
  finally { if (ticket === generation) loading.value = false; }
}
async function more() {
  if (!props.id || !detail.value?.nextEventId || loading.value) return;
  const ticket = ++generation; loading.value = true; error.value = '';
  try {
    const result = await auditApi.detail(props.id, detail.value.nextEventId);
    if (ticket === generation && detail.value) detail.value = { ...result, events: [...detail.value.events, ...result.events] };
  } catch (e) { if (ticket === generation) { if (e instanceof ApiError && (e.status === 401 || e.status === 403)) detail.value = null; error.value = e instanceof Error ? e.message : '加载更多记录失败'; } }
  finally { if (ticket === generation) loading.value = false; }
}
watch(() => props.id, () => { ++generation; detail.value = null; if (props.id) void load(); }, { immediate: true });
onBeforeUnmount(() => { ++generation; });
</script>
<template>
  <NDrawer :show="Boolean(id)" :width="720" style="max-width:100vw" @update:show="value => { if (!value) emit('close'); }">
    <NDrawerContent title="审计详情" closable>
      <template #header>审计详情 <RefreshButton :loading="loading" label="刷新详情" @click="load" /></template>
      <NAlert v-if="error" type="error" :bordered="false">{{ error }}</NAlert>
      <NSpin :show="loading">
        <template v-if="detail">
          <NDescriptions :column="1" label-placement="left" bordered>
            <NDescriptionsItem label="操作">{{ actionLabel(detail.action) }}</NDescriptionsItem>
            <NDescriptionsItem label="结果">{{ resultLabel(detail.state) }}</NDescriptionsItem>
            <NDescriptionsItem label="操作人">{{ detail.actor }}</NDescriptionsItem>
            <NDescriptionsItem label="时间">{{ timeLabel(detail.at) }} → {{ timeLabel(detail.finishedAt) }}</NDescriptionsItem>
            <NDescriptionsItem label="模块 / 实例">{{ moduleLabel(detail.module) }} / {{ detail.instanceId || '全局或历史未记录' }}</NDescriptionsItem>
            <NDescriptionsItem label="来源">{{ sourceLabel(detail.source) }} · {{ detail.ip || '未记录来源 IP' }}</NDescriptionsItem>
            <NDescriptionsItem label="目标">{{ detail.target || '—' }}</NDescriptionsItem>
            <NDescriptionsItem label="操作 ID">{{ detail.operationId || '历史记录无关联 ID' }}</NDescriptionsItem>
            <NDescriptionsItem v-if="detail.method" label="请求">{{ detail.method }} {{ detail.path }} · HTTP {{ detail.httpStatus ?? '结果未确认' }}</NDescriptionsItem>
          </NDescriptions>
          <NAlert v-if="detail.state==='unknown'||detail.state==='accepted'" type="warning" :bordered="false" class="space">{{ detail.state==='unknown'?'请求中断、进程重启或结果未能写入，不能据此认定操作成功。':'此操作已受理，请结合后续业务记录确认最终结果。' }}</NAlert>
          <p class="hint">成功表示该层操作完成；命令接收或编辑器触发成功不等于现场设备执行成功。敏感内容不会展示。</p>
          <h3>关联业务记录</h3>
          <NEmpty v-if="!detail.events.length" description="仅有请求记录，没有字段级变更详情" />
          <article v-for="event in detail.events" :key="event.id" class="event">
            <strong>{{ actionLabel(event.action) }}</strong><span class="hint"> · {{ event.result }} · {{ timeLabel(event.at) }}</span>
            <p class="hint">对象：{{ event.target || '—' }} · 操作人：{{ event.actor }}</p>
            <div v-if="changesFrom(event.detail).length" class="table-scroll">
              <table><thead><tr><th>修改项</th><th>修改前</th><th>修改后</th></tr></thead>
                <tbody><tr v-for="change in changesFrom(event.detail)" :key="change.field"><td>{{ change.field }}</td><td>{{ change.before }}</td><td>{{ change.after }}</td></tr></tbody>
              </table>
            </div>
            <p v-for="field in sensitiveChangesFrom(event.detail)" :key="field" class="hint">{{ field }}：已变更，敏感值不记录</p>
            <NCollapse v-if="event.detail"><NCollapseItem title="查看脱敏详情" :name="event.id"><pre>{{ event.detail }}</pre></NCollapseItem></NCollapse>
            <p v-else class="hint">此记录未保存修改前后值。</p>
          </article>
          <NButton v-if="detail.nextEventId" :loading="loading" @click="more">加载更多业务记录</NButton>
        </template>
      </NSpin>
    </NDrawerContent>
  </NDrawer>
</template>
<style scoped>
.space,.event{margin-top:16px}.hint{color:var(--muted);font-size:12px;line-height:1.7}.event{padding:12px 0;border-top:1px solid var(--border)}.table-scroll{overflow:auto;margin:12px 0}table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;border-bottom:1px solid var(--border);padding:8px;overflow-wrap:anywhere}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}.event :deep(.n-collapse){margin-top:8px}
</style>
