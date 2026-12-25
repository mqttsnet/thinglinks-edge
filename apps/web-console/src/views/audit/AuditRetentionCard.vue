<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount } from 'vue';
import { NCard, NForm, NFormItem, NInputNumber, NSwitch, NCheckbox, NButton, NAlert, NSpace, useMessage } from 'naive-ui';
import { auditApi, type AuditPolicy } from '../../api/audit-api';
import { ApiError } from '../../api/client';
import RefreshButton from '../../components/RefreshButton.vue';
import { createSettingsDraft } from '../auth/settings/draft-state';
import { useUnsavedGuard } from '../auth/settings/useUnsavedGuard';
import { formatTime, t, serverText } from '../../i18n/index.ts';
const draft = createSettingsDraft<AuditPolicy>(), form = draft.value;
const current = ref<AuditPolicy | null>(null), loading = ref(false), saving = ref(false), confirm = ref(false), error = ref('');
const maintenance = ref<{ lastRunAt: string | null; removed: number; error: string } | null>(null);
const message = useMessage();useUnsavedGuard(draft.dirty);
const destructive = computed(() => form.value?.enabled && current.value && (!current.value.enabled || form.value.retentionDays<current.value.retentionDays || form.value.maxRows<current.value.maxRows));
async function refresh() {
  if (loading.value || saving.value) return;
  loading.value = true;error.value = '';const ticket = draft.begin();
  try { const [result, state] = await Promise.all([auditApi.policy(), auditApi.status()]); maintenance.value = state; if (draft.receive(result, result.revision, ticket)) current.value = result; }
  catch (e) { error.value = e instanceof Error ? e.message : t('audit.retention.loadFailed'); }
  finally { loading.value = false; }
}
async function save() {
  if (!form.value || saving.value || draft.conflict.value) return;
  saving.value = true;error.value = '';
  try { const result = await auditApi.savePolicy({ ...form.value, revision: draft.revision.value! }, confirm.value);
    current.value = result;draft.committed(result, result.revision);confirm.value = false;message.success(result.enabled ? t('audit.retention.savedEnabled') : t('audit.retention.savedDisabled'));
  } catch (e) {
    error.value = e instanceof Error ? e.message : t('common.saveFailed');
    if (e instanceof ApiError && e.status===409) { saving.value = false;await refresh();error.value=e.message; }
  } finally { saving.value = false; }
}
function update(key: 'enabled' | 'retentionDays' | 'maxRows', value: unknown) { if (form.value) form.value = { ...form.value, [key]: value }; }
onMounted(() => { void refresh(); });onBeforeUnmount(() => draft.dispose());
</script>
<template>
  <NCard :title="t('audit.retention.title')" :bordered="false" class="audit-retention">
    <template #header-extra><RefreshButton :label="t('audit.retention.refresh')" :loading="loading" :disabled="saving" @click="refresh" /></template>
    <NAlert v-if="error" type="error" :bordered="false" class="notice">{{ error }}</NAlert>
    <NAlert v-if="draft.conflict.value" type="warning" :bordered="false" class="notice">{{ t('audit.retention.conflict') }}</NAlert>
    <NAlert v-else-if="draft.dirty.value" type="info" :bordered="false" class="notice">{{ t('audit.retention.dirty') }}</NAlert>
    <NAlert v-if="maintenance?.error" type="warning" :bordered="false" class="notice">{{ serverText(maintenance.error) }}</NAlert>
    <p v-if="maintenance?.lastRunAt" class="hint">{{ t('audit.retention.lastRun', { time: formatTime(maintenance.lastRunAt), count: maintenance.removed }) }}</p>
    <NForm v-if="form&&current" label-placement="top" :disabled="saving">
      <NFormItem :label="t('audit.retention.autoCleanup')"><NSwitch :value="form.enabled" :aria-label="t('audit.retention.autoCleanup')" @update:value="update('enabled',$event)" /></NFormItem>
      <p class="hint">{{ t('audit.retention.autoCleanupHint') }}</p>
      <div class="fields"><NFormItem :label="t('audit.retention.retentionDays')"><NInputNumber :value="form.retentionDays" :min="7" :max="3650" :aria-label="t('audit.retention.retentionDaysAria')" @update:value="update('retentionDays',$event)" /></NFormItem>
        <NFormItem :label="t('audit.retention.maxRows')"><NInputNumber :value="form.maxRows" :min="1000" :max="1000000" :step="1000" :aria-label="t('audit.retention.maxRowsAria')" @update:value="update('maxRows',$event)" /></NFormItem></div>
      <NAlert v-if="destructive" type="warning" :bordered="false" class="notice"><p>{{ t('audit.retention.destructive') }}</p><NCheckbox v-model:checked="confirm">{{ t('audit.retention.confirm') }}</NCheckbox></NAlert>
      <p class="hint">{{ t('audit.retention.limitHint') }}</p>
      <NSpace justify="end"><NButton :disabled="!draft.dirty.value||saving" @click="draft.discard(); confirm=false">{{ t('audit.retention.discard') }}</NButton><NButton type="primary" :disabled="!draft.dirty.value||loading||draft.conflict.value||Boolean(destructive&&!confirm)" :loading="saving" @click="save">{{ t('audit.retention.save') }}</NButton></NSpace>
    </NForm>
    <NButton quaternary type="primary" class="entry" @click="$router.push({name:'audit'})">{{ t('audit.viewLog') }}</NButton>
  </NCard>
</template>
<style scoped>
.audit-retention{margin-top:16px}.notice{margin-bottom:12px}.hint{font-size:var(--fs-xs);color:var(--muted);line-height:1.7}.fields{display:grid;grid-template-columns:1fr 1fr;gap:16px}.fields :deep(.n-input-number){width:100%}.entry{margin-top:12px}@media(max-width:560px){.fields{grid-template-columns:1fr}}
</style>
