<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount } from 'vue';
import { NCard, NForm, NFormItem, NInputNumber, NSwitch, NCheckbox, NButton, NAlert, NSpace, useMessage } from 'naive-ui';
import { auditApi, type AuditPolicy } from '../../api/audit-api';
import { ApiError } from '../../api/client';
import RefreshButton from '../../components/RefreshButton.vue';
import { createSettingsDraft } from '../auth/settings/draft-state';
import { useUnsavedGuard } from '../auth/settings/useUnsavedGuard';
const draft = createSettingsDraft<AuditPolicy>(), form = draft.value;
const current = ref<AuditPolicy | null>(null), loading = ref(false), saving = ref(false), confirm = ref(false), error = ref('');
const maintenance = ref<{ lastRunAt: string | null; removed: number; error: string } | null>(null);
const message = useMessage();useUnsavedGuard(draft.dirty);
const destructive = computed(() => form.value?.enabled && current.value && (!current.value.enabled || form.value.retentionDays<current.value.retentionDays || form.value.maxRows<current.value.maxRows));
async function refresh() {
  if (loading.value || saving.value) return;
  loading.value = true;error.value = '';const ticket = draft.begin();
  try { const [result, state] = await Promise.all([auditApi.policy(), auditApi.status()]); maintenance.value = state; if (draft.receive(result, result.revision, ticket)) current.value = result; }
  catch (e) { error.value = e instanceof Error ? e.message : '审计策略读取失败'; }
  finally { loading.value = false; }
}
async function save() {
  if (!form.value || saving.value || draft.conflict.value) return;
  saving.value = true;error.value = '';
  try { const result = await auditApi.savePolicy({ ...form.value, revision: draft.revision.value! }, confirm.value);
    current.value = result;draft.committed(result, result.revision);confirm.value = false;message.success(result.enabled ? '审计策略已保存，后台将在下一轮维护时执行' : '审计策略已保存，自动清理保持关闭');
  } catch (e) {
    error.value = e instanceof Error ? e.message : '保存失败';
    if (e instanceof ApiError && e.status===409) { saving.value = false;await refresh();error.value=e.message; }
  } finally { saving.value = false; }
}
function update(key: 'enabled' | 'retentionDays' | 'maxRows', value: unknown) { if (form.value) form.value = { ...form.value, [key]: value }; }
onMounted(() => { void refresh(); });onBeforeUnmount(() => draft.dispose());
</script>
<template>
  <NCard title="审计日志保留" :bordered="false" class="audit-retention">
    <template #header-extra><RefreshButton label="刷新审计策略" :loading="loading" :disabled="saving" @click="refresh" /></template>
    <NAlert v-if="error" type="error" :bordered="false" class="notice">{{ error }}</NAlert>
    <NAlert v-if="draft.conflict.value" type="warning" :bordered="false" class="notice">策略已被其他管理员修改，草稿仍保留。请放弃草稿后重新编辑。</NAlert>
    <NAlert v-else-if="draft.dirty.value" type="info" :bordered="false" class="notice">有未保存修改，刷新不会覆盖草稿。</NAlert>
    <NAlert v-if="maintenance?.error" type="warning" :bordered="false" class="notice">{{ maintenance.error }}</NAlert>
    <p v-if="maintenance?.lastRunAt" class="hint">最近维护：{{ new Date(maintenance.lastRunAt).toLocaleString() }} · 清理 {{ maintenance.removed }} 条</p>
    <NForm v-if="form&&current" label-placement="top" :disabled="saving">
      <NFormItem label="自动清理过期或超量审计"><NSwitch :value="form.enabled" aria-label="自动清理过期或超量审计" @update:value="update('enabled',$event)" /></NFormItem>
      <p class="hint">默认不清理原有审计。启用后，每分钟按保留天数和记录上限清理最旧记录；当前仍在执行的请求不会被删除。清理也会留下审计记录。</p>
      <div class="fields"><NFormItem label="保留天数"><NInputNumber :value="form.retentionDays" :min="7" :max="3650" aria-label="审计保留天数" @update:value="update('retentionDays',$event)" /></NFormItem>
        <NFormItem label="记录上限"><NInputNumber :value="form.maxRows" :min="1000" :max="1000000" :step="1000" aria-label="审计记录上限" @update:value="update('maxRows',$event)" /></NFormItem></div>
      <NAlert v-if="destructive" type="warning" :bordered="false" class="notice"><p>此调整将允许后台删除过期或超量日志。请先导出需要长期留存的记录；清理后无法在页面恢复。</p><NCheckbox v-model:checked="confirm">我确认按新策略自动清理</NCheckbox></NAlert>
      <p class="hint">记录上限按操作记录计算，关联业务详情随操作一起保留或清理。正在执行的操作可能暂时超出上限；不在运行中压缩数据库文件。</p>
      <NSpace justify="end"><NButton :disabled="!draft.dirty.value||saving" @click="draft.discard(); confirm=false">放弃修改，加载最新</NButton><NButton type="primary" :disabled="!draft.dirty.value||loading||draft.conflict.value||Boolean(destructive&&!confirm)" :loading="saving" @click="save">保存审计策略</NButton></NSpace>
    </NForm>
    <NButton quaternary type="primary" class="entry" @click="$router.push({name:'audit'})">查看审计日志 →</NButton>
  </NCard>
</template>
<style scoped>
.audit-retention{margin-top:16px}.notice{margin-bottom:12px}.hint{font-size:12px;color:var(--muted);line-height:1.7}.fields{display:grid;grid-template-columns:1fr 1fr;gap:16px}.fields :deep(.n-input-number){width:100%}.entry{margin-top:12px}@media(max-width:560px){.fields{grid-template-columns:1fr}}
</style>
