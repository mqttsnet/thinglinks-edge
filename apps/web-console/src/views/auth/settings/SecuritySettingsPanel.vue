<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { NButton, NCard, NForm, NFormItem, NInputNumber, NSwitch, NSpace, NAlert, NSpin, useMessage, useDialog } from 'naive-ui';
import { api, ApiError } from '../../../api/client';
import type { SystemSettings } from '../../../api/types';
import { SecurityDraft } from './security-draft';
import FieldHelp from '../../../components/FieldHelp.vue';
import RefreshButton from '../../../components/RefreshButton.vue';
import TotpSettingsCard from './TotpSettingsCard.vue';
import { formatTime, t } from '../../../i18n/index.ts';
import I18nText from '../../../i18n/I18nText.ts';

const message = useMessage(); const dialog = useDialog();
const draft = reactive(new SecurityDraft());
const loading = ref(false); const saving = ref(false); const error = ref(''); const canManage = ref(false);
const skewSec = ref<number | null>(null); const mfaEnabled = ref(false);
const updatedAt = computed(() => draft.latest?.updatedAt ?? '');
const updatedBy = computed(() => draft.latest?.updatedBy ?? '');
const totpCard = ref<InstanceType<typeof TotpSettingsCard> | null>(null);
const sensitive = ref(false);
const reauth = ref(false);
const dbTime = (value: string) => formatTime(value);
const displayValue = (value: unknown) => typeof value === 'boolean' ? (value ? t('settings.security.on') : t('settings.security.off')) : String(value);

async function refresh() {
  if (loading.value || saving.value) return;
  loading.value = true; error.value = '';
  try {
    const start = Date.now(); const result = await api.settings();
    skewSec.value = Math.round((start + (Date.now() - start) / 2 - Date.parse(result.serverTime)) / 1000);
    canManage.value = result.canManage; draft.receive(result.settings);
  } catch (e) { error.value = e instanceof Error ? e.message : t('settings.security.loadFailed'); }
  finally { loading.value = false; }
}
async function refreshAll() { await Promise.all([refresh(), totpCard.value?.refresh()]); }
async function save() {
  if (!draft.baseline || !draft.dirty || draft.hasConflict || saving.value) return;
  saving.value = true;
  try {
    const result = await api.saveSettings({ ...draft.form, expectedRevision: draft.baseline.revision });
    draft.latest = result.settings; draft.discard();
    message.success(t('settings.security.saved'));
    await totpCard.value?.refresh();
  } catch (e) {
    if (e instanceof ApiError && e.status === 409 && typeof e.payload === 'object' && e.payload !== null && 'current' in e.payload) {
      draft.receive(e.payload.current as SystemSettings);
    }
    message.error(e instanceof Error ? e.message : t('settings.security.saveFailed'));
  } finally { saving.value = false; }
}
function discard() {
  dialog.warning({ title: t('settings.security.discardTitle'), content: t('settings.security.discardContent'),
    positiveText: t('settings.security.discardConfirm'), negativeText: t('settings.common.keepEditing'), onPositiveClick: () => { draft.discard(); } });
}
const needsLeaveConfirmation = computed(() => !reauth.value && (draft.dirty || sensitive.value));
const beforeUnload = (event: BeforeUnloadEvent) => { if (needsLeaveConfirmation.value) { event.preventDefault(); event.returnValue = ''; } };
onBeforeRouteLeave(() => !needsLeaveConfirmation.value || new Promise<boolean>(resolve => {
  dialog.warning({ title: t('settings.security.leaveTitle'), content: sensitive.value ? t('settings.security.leaveSensitive') : t('settings.security.leaveDirty'),
    positiveText: t('settings.security.leaveConfirm'), negativeText: t('settings.common.keepEditing'), onPositiveClick: () => resolve(true),
    onNegativeClick: () => resolve(false), onClose: () => resolve(false), onMaskClick: () => resolve(false) });
}));
onMounted(() => { void refresh(); window.addEventListener('beforeunload', beforeUnload); });
onUnmounted(() => window.removeEventListener('beforeunload', beforeUnload));
</script>

<template>
  <div class="panel">
    <div class="panel-bar"><span class="muted">{{ t('settings.security.intro') }}</span><RefreshButton :loading="loading" :disabled="saving" @click="refreshAll" /></div>
    <TotpSettingsCard ref="totpCard" :skew-sec="skewSec" @enabled="mfaEnabled = $event" @sensitive="sensitive = $event" @reauth="reauth = true" />
    <NAlert v-if="error" type="error" :bordered="false" style="margin-bottom:14px">{{ t('settings.security.loadError', { error }) }}</NAlert>
    <NAlert v-if="draft.hasConflict" type="warning" :bordered="false" style="margin-bottom:14px">
      <b>{{ t('settings.security.conflict.title') }}</b>
      <table class="conflict-table"><thead><tr><th>{{ t('settings.security.conflict.field') }}</th><th>{{ t('settings.security.conflict.before') }}</th><th>{{ t('settings.security.conflict.latest') }}</th><th>{{ t('settings.security.conflict.draft') }}</th></tr></thead>
        <tbody><tr v-for="item in draft.conflicts" :key="item.key"><td>{{ t(item.labelKey) }}</td><td>{{ displayValue(item.before) }}</td><td>{{ displayValue(item.latest) }}</td><td>{{ displayValue(item.draft) }}</td></tr></tbody></table>
      <NSpace><NButton size="small" @click="draft.rebase()">{{ t('settings.security.conflict.keepMine') }}</NButton><NButton size="small" @click="discard">{{ t('settings.security.conflict.loadLatest') }}</NButton></NSpace>
      <p class="muted sm">{{ t('settings.security.conflict.note') }}</p>
    </NAlert>
    <NSpin :show="loading && !draft.baseline">
      <!-- 第二屏：安全策略。管理员可改，其他人只读 -->
      <NCard class="card" :title="t('settings.security.cardTitle')" :bordered="false">
        <NAlert v-if="draft.baseline && !canManage" type="info" :bordered="false" style="margin-bottom:14px">
          {{ t('settings.security.readOnly') }}
        </NAlert>

        <NAlert v-if="draft.dirty" type="info" :bordered="false" style="margin-bottom:14px">{{ t('settings.security.dirty') }}</NAlert>
        <NAlert v-if="!draft.baseline" :type="error ? 'error' : 'info'" :bordered="false">{{ loading ? t('settings.security.loadingPolicy') : t('settings.security.notLoaded') }}</NAlert>
        <NForm v-else label-placement="top" :disabled="!canManage || saving || Boolean(error)">
          <NSpace :size="14">
            <NFormItem style="flex:1;min-width:260px">
              <template #label>
                {{ t('settings.security.fields.sessionIdleMin') }}
                <FieldHelp>
                  <p>{{ t('settings.security.help.sessionIdle') }}</p>
                  <p>{{ t('settings.security.help.sessionIdleSites') }}</p>
                </FieldHelp>
              </template>
              <NInputNumber v-model:value="draft.form.sessionIdleMin" :min="5" :max="43200">
                <template #suffix>{{ t('settings.security.unitMinutes') }}</template>
              </NInputNumber>
            </NFormItem>
            <NFormItem style="flex:1;min-width:260px">
              <template #label>
                {{ t('settings.security.fields.updateCheckEnabled') }}
                <FieldHelp>
                  <I18nText k="settings.security.help.updateCheck" tag="p">
                    <template #noRequests><b>{{ t('settings.security.help.noRequests') }}</b></template>
                  </I18nText>
                  <p>{{ t('settings.security.help.updateCheckWhy') }}</p>
                </FieldHelp>
              </template>
              <NSwitch v-model:value="draft.form.updateCheckEnabled" />
            </NFormItem>
          </NSpace>

          <NSpace :size="14">
            <NFormItem style="flex:1;min-width:260px">
              <template #label>
                {{ t('settings.security.fields.loginMaxFailures') }}
                <FieldHelp>
                  <p>{{ t('settings.security.help.maxFailures') }}</p>
                  <p>{{ t('settings.security.help.maxFailuresPerIp') }}</p>
                </FieldHelp>
              </template>
              <NInputNumber v-model:value="draft.form.loginMaxFailures" :min="3" :max="20">
                <template #suffix>{{ t('settings.security.unitTimes') }}</template>
              </NInputNumber>
            </NFormItem>
            <NFormItem style="flex:1;min-width:260px">
              <template #label>
                {{ t('settings.security.fields.loginLockMin') }}
                <FieldHelp><p>{{ t('settings.security.help.lockDuration') }}</p></FieldHelp>
              </template>
              <NInputNumber v-model:value="draft.form.loginLockMin" :min="1" :max="1440">
                <template #suffix>{{ t('settings.security.unitMinutes') }}</template>
              </NInputNumber>
            </NFormItem>
          </NSpace>

          <NFormItem>
            <template #label>
              {{ t('settings.security.fields.require2fa') }}
              <FieldHelp>
                <I18nText k="settings.security.help.require2fa" tag="p">
                  <template #onlyEnroll><b>{{ t('settings.security.help.onlyEnroll') }}</b></template>
                </I18nText>
                <p class="fh-warn">{{ t('settings.security.help.require2faClock') }}</p>
                <p>{{ t('settings.security.help.require2faLost') }}</p>
              </FieldHelp>
            </template>
            <NSwitch v-model:value="draft.form.require2fa" />
          </NFormItem>

          <NAlert v-if="draft.form.require2fa && !mfaEnabled" type="warning" :bordered="false">
            {{ t('settings.security.selfNotEnrolled') }}
          </NAlert>
        </NForm>

        <template v-if="canManage" #footer>
          <NSpace justify="space-between" align="center">
            <span class="muted sm">
              {{ updatedAt ? t('settings.security.lastModified', { time: dbTime(updatedAt), user: updatedBy }) : t('settings.security.neverModified') }}
            </span>
            <NButton type="primary" :loading="saving" :disabled="!draft.dirty || draft.hasConflict || Boolean(error)" @click="save">{{ t('settings.security.saveApply') }}</NButton>
          </NSpace>
        </template>
      </NCard>

    </NSpin>
  </div>
</template>
<style scoped>
.panel-bar { display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; gap:12px; }
.card { border-radius:var(--r); box-shadow:var(--shadow); margin-bottom:16px; }
.muted { color:var(--muted); } .sm { font-size:var(--fs-xs); }
.conflict-table { width:100%; text-align:left; margin:12px 0; border-collapse:collapse; }
.conflict-table th, .conflict-table td { padding:6px; border-bottom:1px solid var(--border); }
</style>
