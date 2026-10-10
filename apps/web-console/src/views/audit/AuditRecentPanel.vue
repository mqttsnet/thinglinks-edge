<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue';
import { NButton } from 'naive-ui';
import { auditApi, type AuditItem } from '../../api/audit-api';
import { ApiError } from '../../api/client';
import { createRefreshTask } from '../../api/refresh-task';
import { actionLabel, resultLabel, timeLabel } from './audit-format';
const props = defineProps<{ refreshKey: string }>();
const items = ref<AuditItem[] | null>(null), error = ref('');
const task = createRefreshTask();
function refresh() {
  return task.run(async current => {
    try { const page = await auditApi.recent(); if (current()) { items.value = page.items; error.value = ''; } }
    catch (e) { if (current()) { if (e instanceof ApiError && (e.status === 401 || e.status === 403)) items.value = null; error.value = e instanceof Error ? e.message : '审计记录暂不可用'; } }
  });
}
watch(() => props.refreshKey, () => { void refresh(); }, { immediate: true });
onBeforeUnmount(() => task.dispose());
</script>
<template>
  <section class="dashboard-panel">
    <div class="dashboard-heading"><h3>最近操作</h3><RouterLink class="dashboard-link" to="/audit">查看审计日志 →</RouterLink></div>
    <p v-if="error" class="dashboard-notice">{{ error }}。{{ items ? '以下为上次读取的记录。' : '' }} <NButton size="small" @click="refresh">重试</NButton></p>
    <p v-else-if="!items" class="dashboard-notice">正在读取操作记录…</p>
    <p v-else-if="!items.length" class="dashboard-notice">尚无审计记录。</p>
    <ul v-if="items?.length" class="recent-audit">
      <li v-for="item in items" :key="item.id"><div><strong>{{ item.actor }}</strong> · {{ actionLabel(item.action) }} <span class="result">{{ resultLabel(item.state) }}</span><time>{{ timeLabel(item.at) }}</time></div><RouterLink class="dashboard-link" :to="{ name:'audit', query:{record:item.id} }">详情</RouterLink></li>
    </ul>
  </section>
</template>
<style scoped>
.recent-audit{list-style:none;padding:0;margin:0}.recent-audit li{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid var(--border);font-size:13px;overflow-wrap:anywhere}.recent-audit li:last-child{border:0}.recent-audit time{display:block;margin-top:4px;color:var(--text-2);font-size:12px}.result{display:inline-block;margin-left:6px;color:var(--text-2);font-size:12px}
</style>
