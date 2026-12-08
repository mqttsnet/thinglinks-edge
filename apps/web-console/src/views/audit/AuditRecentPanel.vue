<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue';
import { NButton } from 'naive-ui';
import { auditApi, type AuditItem } from '../../api/audit-api';
import { ApiError } from '../../api/client';
import { createRefreshTask } from '../../api/refresh-task';
import { actionLabel, resultLabel, timeLabel } from './audit-format';
import { t } from '../../i18n/index.ts';
const props = defineProps<{ refreshKey: string }>();
const items = ref<AuditItem[] | null>(null), error = ref('');
const task = createRefreshTask();
function refresh() {
  return task.run(async current => {
    try { const page = await auditApi.recent(); if (current()) { items.value = page.items; error.value = ''; } }
    catch (e) { if (current()) { if (e instanceof ApiError && (e.status === 401 || e.status === 403)) items.value = null; error.value = e instanceof Error ? e.message : t('audit.recent.unavailable'); } }
  });
}
watch(() => props.refreshKey, () => { void refresh(); }, { immediate: true });
onBeforeUnmount(() => task.dispose());
</script>
<template>
  <section class="dashboard-panel">
    <div class="dashboard-heading"><h3>{{ t('audit.recent.title') }}</h3><RouterLink class="dashboard-link" to="/audit">{{ t('audit.viewLog') }}</RouterLink></div>
    <p v-if="error" class="dashboard-notice">{{ items ? t('audit.recent.errorKept', { message: error }) : t('audit.recent.error', { message: error }) }} <NButton size="small" @click="refresh">{{ t('common.retry') }}</NButton></p>
    <p v-else-if="!items" class="dashboard-notice">{{ t('audit.recent.loading') }}</p>
    <p v-else-if="!items.length" class="dashboard-notice">{{ t('audit.recent.empty') }}</p>
    <ul v-if="items?.length" class="recent-audit">
      <li v-for="item in items" :key="item.id"><div><strong>{{ item.actor }}</strong> · {{ actionLabel(item.action) }} <span class="result">{{ resultLabel(item.state) }}</span><time>{{ timeLabel(item.at) }}</time></div><RouterLink class="dashboard-link" :to="{ name:'audit', query:{record:item.id} }">{{ t('common.details') }}</RouterLink></li>
    </ul>
  </section>
</template>
<style scoped>
.recent-audit{list-style:none;padding:0;margin:0}.recent-audit li{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid var(--border);font-size:var(--fs-sm);overflow-wrap:anywhere}.recent-audit li:last-child{border:0}.recent-audit time{display:block;margin-top:4px;color:var(--text-2);font-size:var(--fs-xs)}.result{display:inline-block;margin-left:6px;color:var(--text-2);font-size:var(--fs-xs)}
</style>
