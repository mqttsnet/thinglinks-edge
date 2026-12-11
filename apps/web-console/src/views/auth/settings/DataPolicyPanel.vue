<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  NAlert, NButton, NCard, NCheckbox, NForm, NFormItem,
  NInputNumber, NSelect, NSpace, NSpin, NTag, useMessage,
} from 'naive-ui';
import RefreshButton from '../../../components/RefreshButton.vue';
import { systemSettingsApi, type DataPolicyConfig, type DataPolicyView } from '../../../api/system-settings-api';
import { ApiError } from '../../../api/client';
import { can, loadPermissions } from '../../../api/permissions';
import { createSettingsDraft } from './draft-state';
import { useUnsavedGuard } from './useUnsavedGuard';
import { formatNumber, t } from '../../../i18n/index.ts';

const draft = createSettingsDraft<DataPolicyConfig>();
const form = draft.value;
const current = ref<DataPolicyView | null>(null);
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const confirmLoss = ref(false);
const message = useMessage();
const manage = computed(() => can('system:manage'));
const dirty = draft.dirty;
useUnsavedGuard(dirty);

const policies = computed(() => [
  { label: t('settings.data.policies.stopAccepting'), value: 'stop-accepting' },
  { label: t('settings.data.policies.dropNewest'), value: 'drop-newest' },
  { label: t('settings.data.policies.dropOldest'), value: 'drop-oldest' },
]);
const lossChange = computed(() =>
  form.value && current.value
  && form.value.spoolFullPolicy !== current.value.config.spoolFullPolicy
  && form.value.spoolFullPolicy !== 'stop-accepting',
);

function update(key: keyof DataPolicyConfig, value: unknown) {
  if (form.value) form.value = { ...form.value, [key]: value };
}

const bytes = (value: number) => `${formatNumber(value / 1048576, { maximumFractionDigits: 1 })} MiB`;

async function refresh() {
  if (loading.value || saving.value) return;
  const ticket = draft.begin();
  loading.value = true;
  error.value = '';
  try {
    const result = await systemSettingsApi.dataPolicy();
    if (draft.receive(result.config, result.revision, ticket)) current.value = result;
  } catch (e) {
    error.value = e instanceof Error ? e.message : t('settings.data.loadFailed');
  } finally {
    loading.value = false;
  }
}

async function save() {
  if (!form.value || draft.revision.value === null || saving.value) return;
  saving.value = true;
  error.value = '';
  try {
    const result = await systemSettingsApi.saveDataPolicy({ ...form.value }, draft.revision.value, confirmLoss.value);
    current.value = result;
    draft.committed(result.config, result.revision);
    confirmLoss.value = false;
    message.success(t('settings.data.saved'));
  } catch (e) {
    error.value = e instanceof Error ? e.message : t('common.saveFailed');
    if (e instanceof ApiError && e.status === 409) {
      saving.value = false;
      await refresh();
      error.value = e.message;
    }
  } finally {
    saving.value = false;
  }
}

onMounted(() => {
  void loadPermissions();
  void refresh();
});
onBeforeUnmount(() => draft.dispose());
</script>

<template>
  <NCard :title="t('settings.data.title')" :bordered="false">
    <template #header-extra>
      <RefreshButton :loading="loading" :disabled="saving" :label="t('settings.data.refresh')" @click="refresh" />
    </template>
    <NAlert v-if="error" type="error" :bordered="false" class="notice">{{ error }}</NAlert>
    <NAlert v-if="draft.conflict.value" type="warning" :bordered="false" class="notice">{{ t('settings.data.conflict') }}</NAlert>
    <NAlert v-if="dirty" type="info" :bordered="false" class="notice">{{ t('settings.data.dirty') }}</NAlert>
    <NSpin :show="loading && !current">
      <template v-if="current && form">
        <div class="stats">
          <div>
            <span>{{ t('settings.data.stats.historyRows') }}</span>
            <b>{{ t('settings.data.stats.count', { count: formatNumber(current.usage.historyRows) }) }}</b>
          </div>
          <div>
            <span>{{ t('settings.data.stats.spool') }}</span>
            <b>{{ bytes(current.usage.spoolBytes) }} / {{ bytes(current.effective.spoolMaxBytes) }}</b>
          </div>
          <div>
            <span>{{ t('settings.data.stats.pending') }}</span>
            <b>{{ t('settings.data.stats.count', { count: formatNumber(current.usage.spoolPending) }) }}</b>
          </div>
        </div>
        <p class="hint"><NTag size="small">{{ current.configSource==='saved'?t('settings.data.source.saved'):t('settings.data.source.defaults') }}</NTag> {{ t('settings.data.persistHint') }}</p>
        <NForm label-placement="top" :disabled="!manage || saving">
          <div class="grid">
            <NFormItem :label="t('settings.data.fields.historyMaxRows')">
              <NInputNumber
                :value="form.historyMaxRows"
                :min="0"
                :max="100000000"
                :step="10000"
                :aria-label="t('settings.data.fields.historyMaxRows')"
                @update:value="update('historyMaxRows',$event)"
              />
              <template #feedback>{{ t('settings.data.fields.historyMaxRowsHint', { count: formatNumber(current.effective.historyMaxRows) }) }}</template>
            </NFormItem>
            <NFormItem :label="t('settings.data.fields.historyMinGap')">
              <NInputNumber
                :value="form.historyMinGapSec"
                :min="0"
                :max="86400"
                :aria-label="t('settings.data.fields.historyMinGapAria')"
                @update:value="update('historyMinGapSec',$event)"
              />
              <template #feedback>{{ t('settings.data.fields.historyMinGapHint', { seconds: current.effective.historyMinGapSec }) }}</template>
            </NFormItem>
            <NFormItem :label="t('settings.data.fields.spoolMax')">
              <NInputNumber
                :value="form.spoolMaxBytes/1048576"
                :min="1"
                :max="1048576"
                :precision="0"
                :aria-label="t('settings.data.fields.spoolMaxAria')"
                @update:value="update('spoolMaxBytes',$event===null?null:$event*1048576)"
              />
              <template #feedback>{{ t('settings.data.fields.spoolMaxHint') }}</template>
            </NFormItem>
            <NFormItem :label="t('settings.data.fields.replayRate')">
              <NInputNumber
                :value="form.replayRatePerSec"
                :min="1"
                :max="1000"
                :aria-label="t('settings.data.fields.replayRateAria')"
                @update:value="update('replayRatePerSec',$event)"
              />
              <template #feedback>{{ t(current.effective.replayRunning ? 'settings.data.fields.replayRateRunning' : 'settings.data.fields.replayRateIdle', { rate: current.effective.replayRatePerSec }) }}</template>
            </NFormItem>
          </div>
          <NFormItem :label="t('settings.data.fields.spoolFullPolicy')">
            <NSelect
              :value="form.spoolFullPolicy"
              :options="policies"
              :aria-label="t('settings.data.fields.spoolFullPolicy')"
              @update:value="update('spoolFullPolicy',$event)"
            />
          </NFormItem>
          <NAlert type="warning" :bordered="false" class="notice">{{ t('settings.data.capacityWarning') }}</NAlert>
          <NCheckbox v-if="lossChange" v-model:checked="confirmLoss">{{ t('settings.data.confirmLoss') }}</NCheckbox>
        </NForm>
        <p class="hint">{{ t('settings.data.effectHint') }}</p>
        <p class="hint">{{ t('settings.data.logsHint', { size: bytes(current.logs.maxFileBytes), files: current.logs.maxFiles }) }}</p>
        <NSpace justify="end">
          <NButton :disabled="!dirty || saving" @click="draft.discard();confirmLoss=false">{{ t('settings.common.discardReload') }}</NButton>
          <NButton
            v-if="manage"
            type="primary"
            :loading="saving"
            :disabled="!dirty || loading || draft.conflict.value || (!!lossChange && !confirmLoss)"
            @click="save"
          >{{ t('settings.data.save') }}</NButton>
        </NSpace>
      </template>
    </NSpin>
  </NCard>
</template>

<style scoped>
.notice {
  margin-bottom: 12px
}
.stats,.grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px
}
.stats {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  margin-bottom: 16px
}
.stats div {
  display: flex;
  flex-direction: column;
  gap: 6px
}
.stats span,.hint {
  color: var(--muted);
  font-size: var(--fs-xs);
  line-height: 1.7
}
.grid :deep(.n-input-number) {
  width: 100%
}
.hint {
  margin: 12px 0
}
@media(max-width:680px) {
  .stats,.grid {
    grid-template-columns: 1fr
  }
}
</style>
