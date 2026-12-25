<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import {
  NCard, NAlert, NButton, NForm, NFormItem, NInput, NInputNumber,
  NSpace, NSwitch, NTag, NEmpty, NSpin, useMessage,
} from 'naive-ui';
import RefreshButton from '../../../components/RefreshButton.vue';
import { alertsApi, type AlertConfig, type AlertEventsView } from '../../../api/system-settings-api';
import { ApiError } from '../../../api/client';
import { can, loadPermissions } from '../../../api/permissions';
import { createSettingsDraft } from './draft-state';
import { useUnsavedGuard } from './useUnsavedGuard';
import { formatTime, t, type Key, serverText } from '../../../i18n/index.ts';

const draft = createSettingsDraft<AlertConfig>();
const form = draft.value;
const loading = ref(false);
const saving = ref(false);
const eventsLoading = ref(false);
const testing = ref(false);
const error = ref('');
const eventsError = ref('');
const events = ref<AlertEventsView | null>(null);
const current = ref<AlertConfig | null>(null);
const dirty = draft.dirty;
useUnsavedGuard(dirty);

const manage = computed(() => can('system:manage'));
const message = useMessage();
let disposed = false;

/** label 存词典键，渲染时再翻译 */
const fields = [
  { key: 'cloudOfflineSec', label: 'settings.alerts.fields.cloudOfflineSec', min: 10, max: 86400 },
  { key: 'spoolPercent', label: 'settings.alerts.fields.spoolPercent', min: 10, max: 100 },
  { key: 'diskPercent', label: 'settings.alerts.fields.diskPercent', min: 50, max: 99 },
  { key: 'debounceSec', label: 'settings.alerts.fields.debounceSec', min: 5, max: 3600 },
  { key: 'recoverySec', label: 'settings.alerts.fields.recoverySec', min: 5, max: 3600 },
  { key: 'restartCount', label: 'settings.alerts.fields.restartCount', min: 1, max: 100 },
  { key: 'restartWindowSec', label: 'settings.alerts.fields.restartWindowSec', min: 60, max: 86400 },
  { key: 'certificateDays', label: 'settings.alerts.fields.certificateDays', min: 1, max: 365 },
  { key: 'retentionDays', label: 'settings.alerts.fields.retentionDays', min: 1, max: 365 },
] as const satisfies ReadonlyArray<{ key: keyof AlertConfig; label: Key; min: number; max: number }>;
const cloudFields = [
  { key: 'productIdentification', label: 'settings.alerts.cloudFields.productIdentification' },
  { key: 'versionNo', label: 'settings.alerts.cloudFields.versionNo' },
  { key: 'serviceCode', label: 'settings.alerts.cloudFields.serviceCode' },
  { key: 'propertyCode', label: 'settings.alerts.cloudFields.propertyCode' },
] as const satisfies ReadonlyArray<{ key: keyof AlertConfig['cloud']; label: Key }>;

function update(key: keyof AlertConfig, value: unknown) {
  if (form.value) form.value = { ...form.value, [key]: value };
}

function updateCloud(key: keyof AlertConfig['cloud'], value: unknown) {
  if (form.value)
    form.value = { ...form.value, cloud: { ...form.value.cloud, [key]: value } };
}

async function refreshConfig() {
  if (loading.value || saving.value) return;
  loading.value = true;
  error.value = '';
  const ticket = draft.begin();
  try {
    const r = await alertsApi.config();
    if (draft.receive(r, r.revision, ticket)) current.value = r;
  } catch (e) {
    error.value = e instanceof Error ? e.message : t('settings.alerts.loadFailed');
  } finally {
    loading.value = false;
  }
}

async function refreshEvents(older = false) {
  if (eventsLoading.value) return;
  const cursor = older ? events.value?.nextCursor : undefined;
  if (older && !cursor) return;
  eventsLoading.value = true;
  eventsError.value = '';
  try {
    const r = await alertsApi.events(cursor ?? undefined);
    if (!disposed) {
      const previous = events.value?.items ?? [];
      events.value = older
        ? {
            ...r,
            items: [
              ...previous,
              ...r.items.filter(item => !previous.some(existing => existing.id === item.id)),
            ],
          }
        : r;
    }
  } catch (e) {
    if (!disposed) eventsError.value = e instanceof Error ? e.message : t('settings.alerts.eventsLoadFailed');
  } finally {
    eventsLoading.value = false;
  }
}

async function save() {
  if (!form.value || saving.value) return;
  saving.value = true;
  error.value = '';
  try {
    const r = await alertsApi.save({ ...form.value, revision: draft.revision.value! });
    current.value = r;
    draft.committed(r, r.revision);
    message.success(t('settings.alerts.saved'));
    await refreshEvents();
  } catch (e) {
    error.value = e instanceof Error ? e.message : t('common.saveFailed');
    if (e instanceof ApiError && e.status === 409) {
      saving.value = false;
      await refreshConfig();
      error.value = e.message;
    }
  } finally {
    saving.value = false;
  }
}

async function test() {
  if (testing.value || dirty.value) return;
  testing.value = true;
  try {
    await alertsApi.test();
    message.success(t('settings.alerts.testRecorded'));
    await refreshEvents();
  } catch (e) {
    eventsError.value = e instanceof Error ? e.message : t('settings.alerts.testFailed');
  } finally {
    testing.value = false;
  }
}

const format = (value: string | null) => formatTime(value, 'datetime', t('settings.alerts.notChecked'));
const phase = {
  triggered: 'settings.alerts.phase.triggered',
  recovered: 'settings.alerts.phase.recovered',
  test: 'settings.alerts.phase.test',
} as const satisfies Record<string, Key>;
const delivery = {
  local: 'settings.alerts.delivery.local',
  pending: 'settings.alerts.delivery.pending',
  published: 'settings.alerts.delivery.published',
} as const satisfies Record<string, Key>;

onMounted(() => {
  void loadPermissions();
  void refreshConfig();
  void refreshEvents();
});
onBeforeUnmount(() => {
  disposed = true;
  draft.dispose();
});
</script>

<template>
  <div class="alerts">
    <NCard :title="t('settings.alerts.title')" :bordered="false">
      <template #header-extra>
        <RefreshButton :loading="loading" :disabled="saving" :label="t('settings.alerts.refresh')" @click="refreshConfig" />
      </template>
      <NAlert v-if="error" type="error" :bordered="false" class="notice">{{ error }}</NAlert>
      <NAlert v-if="draft.conflict.value" type="warning" :bordered="false" class="notice">{{ t('settings.alerts.conflict') }}</NAlert>
      <NAlert v-else-if="dirty" type="info" :bordered="false" class="notice">{{ t('settings.alerts.dirty') }}</NAlert>
      <NSpin :show="loading && !current">
        <NForm v-if="form && current" label-placement="top" :disabled="saving || !manage">
          <NFormItem :label="t('settings.alerts.monitor')">
            <NSwitch :value="form.enabled" :aria-label="t('settings.alerts.monitor')" @update:value="update('enabled',$event)" />
          </NFormItem>
          <p class="hint">{{ t('settings.alerts.monitorHint') }}</p>
          <div class="grid">
            <NFormItem v-for="field in fields" :key="field.key" :label="t(field.label)">
              <NInputNumber
                :value="form[field.key]"
                :min="field.min"
                :max="field.max"
                :aria-label="t(field.label)"
                @update:value="update(field.key,$event)"
              />
            </NFormItem>
          </div>
          <NAlert type="info" :bordered="false" class="notice">{{ t('settings.alerts.retentionInfo') }}</NAlert>
          <NFormItem :label="t('settings.alerts.cloudLink')">
            <NSwitch
              :value="form.cloud.enabled"
              :aria-label="t('settings.alerts.cloudLink')"
              @update:value="updateCloud('enabled',$event)"
            />
          </NFormItem>
          <template v-if="form.cloud.enabled">
            <p class="hint">{{ t('settings.alerts.cloudHint') }}</p>
            <div class="grid">
              <NFormItem v-for="field in cloudFields" :key="field.key" :label="t(field.label)" required>
                <NInput
                  :value="form.cloud[field.key]"
                  :aria-label="t(field.label)"
                  @update:value="updateCloud(field.key,$event)"
                />
              </NFormItem>
            </div>
            <NAlert type="warning" :bordered="false" class="notice">{{ t('settings.alerts.cloudWarning') }}</NAlert>
          </template>
          <p v-if="current.destination" class="hint">{{ t('settings.alerts.confirmedGateway', { id: current.destination.gatewayId }) }}</p>
          <NSpace justify="end">
            <NButton :disabled="!dirty||saving" @click="draft.discard()">{{ t('settings.common.discardReload') }}</NButton>
            <NButton
              v-if="manage"
              type="primary"
              :disabled="!dirty||loading||draft.conflict.value"
              :loading="saving"
              @click="save"
            >{{ t('settings.alerts.save') }}</NButton>
          </NSpace>
        </NForm>
      </NSpin>
    </NCard>
    <NCard :title="t('settings.alerts.events.title')" :bordered="false">
      <template #header-extra>
        <NSpace>
          <RefreshButton :loading="eventsLoading" :label="t('settings.alerts.events.refresh')" @click="refreshEvents()" />
          <NButton v-if="manage" :loading="testing" :disabled="dirty||!current||saving" @click="test">{{ t('settings.alerts.events.test') }}</NButton>
        </NSpace>
      </template>
      <p class="hint">{{ t('settings.alerts.events.testHint') }}</p>
      <NAlert v-if="eventsError" type="error" :bordered="false" class="notice">{{ eventsError }}</NAlert>
      <template v-if="events">
        <p>{{ t('settings.alerts.events.summary', { active: events.active, pending: events.pending }) }} <span class="hint">{{ t('settings.alerts.events.lastChecked', { time: format(events.lastSampleAt) }) }}</span></p>
        <NAlert v-if="events.queueFull||events.samplingError" type="warning" :bordered="false" class="notice">{{ events.queueFull?t('settings.alerts.events.queueFull'):'' }} {{ events.samplingError }}</NAlert>
        <NEmpty v-if="!events.items.length&&!eventsLoading&&!eventsError" :description="t('settings.alerts.events.empty')" />
        <div v-for="event in events.items" :key="event.id" class="event">
          <div class="event-head">
            <strong>{{ t(phase[event.phase]) }}</strong>
            <NTag size="small" :type="event.delivery==='pending'?'warning':'default'">{{ t(delivery[event.delivery]) }}</NTag>
            <span class="hint">{{ format(event.occurredAt) }}</span>
          </div>
          <p>{{ serverText(event.message) }}</p>
          <p class="hint">{{ t('settings.alerts.events.source', { source: event.source, id: event.id }) }}</p>
          <NAlert v-if="event.lastError" type="warning" :bordered="false">{{ serverText(event.lastError) }}</NAlert>
        </div>
        <NSpace v-if="events.nextCursor" justify="center">
          <NButton :loading="eventsLoading" @click="refreshEvents(true)">{{ t('settings.alerts.events.loadOlder') }}</NButton>
        </NSpace>
      </template>
    </NCard>
  </div>
</template>

<style scoped>
.alerts {
  display: flex;
  flex-direction: column;
  gap: 16px
}
.notice {
  margin-bottom: 12px
}
.hint {
  color: var(--muted);
  font-size: var(--fs-xs);
  line-height: 1.7
}
.grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0 16px
}
.grid :deep(.n-input-number) {
  width: 100%
}
.event {
  padding: 12px 0;
  border-bottom: 1px solid var(--border);
  overflow-wrap: anywhere
}
.event-head {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap
}
.event p {
  margin: 8px 0
}
@media(max-width:680px) {
  .grid {
    grid-template-columns: 1fr
  }
}
</style>
