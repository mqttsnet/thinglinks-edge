<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue';
import { NButton, NDrawer, NDrawerContent, NDescriptions, NDescriptionsItem, NAlert, NSpin, NEmpty, NCollapse, NCollapseItem } from 'naive-ui';
import { auditApi, type AuditDetail } from '../../api/audit-api';
import { ApiError } from '../../api/client';
import RefreshButton from '../../components/RefreshButton.vue';
import { actionLabel, changesFrom, sensitiveChangesFrom, moduleLabel, resultLabel, sourceLabel, timeLabel } from './audit-format';
import { t } from '../../i18n/index.ts';
const props = defineProps<{ id: string | null }>();
const emit = defineEmits<{ close: [] }>();
const detail = ref<AuditDetail | null>(null), loading = ref(false), error = ref('');
let generation = 0;
async function load() {
  if (!props.id) return;
  const ticket = ++generation; loading.value = true; error.value = '';
  try { const result = await auditApi.detail(props.id); if (ticket === generation) detail.value = result; }
  catch (e) { if (ticket === generation) { if (e instanceof ApiError && (e.status === 401 || e.status === 403)) detail.value = null; error.value = e instanceof Error ? e.message : t('audit.detail.loadFailed'); } }
  finally { if (ticket === generation) loading.value = false; }
}
async function more() {
  if (!props.id || !detail.value?.nextEventId || loading.value) return;
  const ticket = ++generation; loading.value = true; error.value = '';
  try {
    const result = await auditApi.detail(props.id, detail.value.nextEventId);
    if (ticket === generation && detail.value) detail.value = { ...result, events: [...detail.value.events, ...result.events] };
  } catch (e) { if (ticket === generation) { if (e instanceof ApiError && (e.status === 401 || e.status === 403)) detail.value = null; error.value = e instanceof Error ? e.message : t('audit.detail.loadMoreFailed'); } }
  finally { if (ticket === generation) loading.value = false; }
}
watch(() => props.id, () => { ++generation; detail.value = null; if (props.id) void load(); }, { immediate: true });
onBeforeUnmount(() => { ++generation; });
</script>
<template>
  <NDrawer :show="Boolean(id)" :width="720" style="max-width:100vw" @update:show="value => { if (!value) emit('close'); }">
    <NDrawerContent :title="t('audit.detail.title')" closable>
      <template #header>{{ t('audit.detail.title') }} <RefreshButton :loading="loading" :label="t('audit.detail.refresh')" @click="load" /></template>
      <NAlert v-if="error" type="error" :bordered="false">{{ error }}</NAlert>
      <NSpin :show="loading">
        <template v-if="detail">
          <NDescriptions :column="1" label-placement="left" bordered>
            <NDescriptionsItem :label="t('audit.detail.action')">{{ actionLabel(detail.action) }}</NDescriptionsItem>
            <NDescriptionsItem :label="t('audit.detail.result')">{{ resultLabel(detail.state) }}</NDescriptionsItem>
            <NDescriptionsItem :label="t('audit.detail.actor')">{{ detail.actor }}</NDescriptionsItem>
            <NDescriptionsItem :label="t('audit.detail.time')">{{ timeLabel(detail.at) }} → {{ timeLabel(detail.finishedAt) }}</NDescriptionsItem>
            <NDescriptionsItem :label="t('audit.detail.moduleInstance')">{{ moduleLabel(detail.module) }} / {{ detail.instanceId || t('audit.detail.globalOrLegacy') }}</NDescriptionsItem>
            <NDescriptionsItem :label="t('audit.detail.source')">{{ sourceLabel(detail.source) }} · {{ detail.ip || t('audit.detail.noIp') }}</NDescriptionsItem>
            <NDescriptionsItem :label="t('audit.detail.target')">{{ detail.target || '—' }}</NDescriptionsItem>
            <NDescriptionsItem :label="t('audit.detail.operationId')">{{ detail.operationId || t('audit.detail.noOperationId') }}</NDescriptionsItem>
            <NDescriptionsItem v-if="detail.method" :label="t('audit.detail.request')">{{ detail.method }} {{ detail.path }} · HTTP {{ detail.httpStatus ?? t('audit.detail.httpUnconfirmed') }}</NDescriptionsItem>
          </NDescriptions>
          <NAlert v-if="detail.state==='unknown'||detail.state==='accepted'" type="warning" :bordered="false" class="space">{{ detail.state==='unknown'?t('audit.detail.unknownWarning'):t('audit.detail.acceptedWarning') }}</NAlert>
          <p class="hint">{{ t('audit.detail.successHint') }}</p>
          <h3>{{ t('audit.detail.related') }}</h3>
          <NEmpty v-if="!detail.events.length" :description="t('audit.detail.noChanges')" />
          <article v-for="event in detail.events" :key="event.id" class="event">
            <strong>{{ actionLabel(event.action) }}</strong><span class="hint"> · {{ event.result }} · {{ timeLabel(event.at) }}</span>
            <p class="hint">{{ t('audit.detail.eventMeta', { target: event.target || '—', actor: event.actor }) }}</p>
            <div v-if="changesFrom(event.detail).length" class="table-scroll">
              <table><thead><tr><th>{{ t('audit.detail.field') }}</th><th>{{ t('audit.detail.before') }}</th><th>{{ t('audit.detail.after') }}</th></tr></thead>
                <tbody><tr v-for="change in changesFrom(event.detail)" :key="change.field"><td>{{ change.field }}</td><td>{{ change.before }}</td><td>{{ change.after }}</td></tr></tbody>
              </table>
            </div>
            <p v-for="field in sensitiveChangesFrom(event.detail)" :key="field" class="hint">{{ t('audit.detail.sensitiveChanged', { field }) }}</p>
            <NCollapse v-if="event.detail"><NCollapseItem :title="t('audit.detail.redacted')" :name="event.id"><pre>{{ event.detail }}</pre></NCollapseItem></NCollapse>
            <p v-else class="hint">{{ t('audit.detail.noValues') }}</p>
          </article>
          <NButton v-if="detail.nextEventId" :loading="loading" @click="more">{{ t('audit.detail.loadMore') }}</NButton>
        </template>
      </NSpin>
    </NDrawerContent>
  </NDrawer>
</template>
<style scoped>
.space,.event{margin-top:16px}.hint{color:var(--muted);font-size:var(--fs-xs);line-height:1.7}.event{padding:12px 0;border-top:1px solid var(--border)}.table-scroll{overflow:auto;margin:12px 0}table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}th,td{text-align:left;border-bottom:1px solid var(--border);padding:8px;overflow-wrap:anywhere}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:var(--fs-xs)}.event :deep(.n-collapse){margin-top:8px}
</style>
