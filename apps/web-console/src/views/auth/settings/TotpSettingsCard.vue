<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue';
import { useRouter } from 'vue-router';
import { NAlert, NButton, NCard, NFormItem, NInput, NSpace, NTag, useMessage } from 'naive-ui';
import { api } from '../../../api/client';
import type { TotpStatus, TotpSetup } from '../../../api/types';
import RefreshButton from '../../../components/RefreshButton.vue';
import I18nText from '../../../i18n/I18nText.ts';
import { t } from '../../../i18n/index.ts';

const props = defineProps<{ skewSec: number | null }>();
const emit = defineEmits<{ enabled: [value: boolean]; sensitive: [value: boolean]; reauth: [] }>();
const router = useRouter(); const message = useMessage();
const status = ref<TotpStatus | null>(null); const loading = ref(false); const busy = ref(false); const error = ref('');
const setup = ref<TotpSetup | null>(null); const enrollCode = ref(''); const codes = ref<string[]>([]);
const action = ref<'rotate' | 'disable' | null>(null); const password = ref(''); const proof = ref('');
const skewBad = computed(() => props.skewSec !== null && Math.abs(props.skewSec) > 30);
const hasSensitive = computed(() => Boolean(setup.value || codes.value.length || password.value || proof.value));
watch(hasSensitive, value => emit('sensitive', value));

async function refresh() {
  if (loading.value) return;
  loading.value = true; error.value = '';
  try { status.value = await api.totpStatus(); emit('enabled', status.value.enabled); }
  catch (e) { status.value = null; emit('enabled', false); error.value = e instanceof Error ? e.message : t('settings.totp.statusLoadFailed'); }
  finally { loading.value = false; }
}
onMounted(refresh); defineExpose({ refresh });

async function beginEnroll() {
  busy.value = true;
  try { setup.value = await api.totpSetup(); enrollCode.value = ''; }
  catch (e) { message.error(e instanceof Error ? e.message : t('settings.totp.enrollStartFailed')); }
  finally { busy.value = false; }
}
async function confirmEnroll() {
  busy.value = true;
  try {
    codes.value = (await api.totpConfirm(enrollCode.value)).codes; setup.value = null; enrollCode.value = '';
    message.success(t('settings.totp.enabled')); await refresh();
  } catch (e) { message.error(e instanceof Error ? e.message : t('settings.totp.enrollFailed')); }
  finally { busy.value = false; }
}
function chooseAction(value: 'rotate' | 'disable' | null) { action.value = value; password.value = ''; proof.value = ''; }
async function confirmAction() {
  if (!action.value || !password.value || (action.value === 'rotate' && !proof.value)) return;
  busy.value = true;
  try {
    if (action.value === 'rotate') {
      codes.value = (await api.totpRotateRecovery(password.value, proof.value)).codes;
      chooseAction(null); message.success(t('settings.totp.rotated')); await refresh();
    } else {
      await api.totpDisable(password.value); codes.value = []; setup.value = null; chooseAction(null);
      emit('reauth'); message.success(t('settings.totp.disabled')); await router.replace({ name: 'login' });
    }
  } catch (e) { message.error(e instanceof Error ? e.message : t('common.operationFailed')); }
  finally { busy.value = false; }
}
async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text); message.success(t('settings.totp.copied')); }
  catch { message.warning(t('settings.totp.copyBlocked')); }
}
</script>

<template>
  <NCard class="card" :title="t('settings.totp.title')" :bordered="false">
    <template #header-extra><RefreshButton :label="t('settings.totp.refresh')" :loading="loading" :disabled="busy" @click="refresh" /></template>
    <div class="status">
      <NTag :type="error ? 'warning' : status?.enabled ? 'success' : 'default'" :bordered="false">
        {{ loading ? t('settings.totp.status.loading') : error ? t('settings.totp.status.unknown') : status?.enabled ? t('settings.totp.status.on') : status ? t('settings.totp.status.off') : t('settings.totp.status.notLoaded') }}
      </NTag>
      <span v-if="status?.enabled" class="muted">{{ t('settings.totp.recoveryLeft', { count: status.recoveryLeft }) }}</span>
      <span v-else-if="status?.required" class="muted">{{ t('settings.totp.required') }}</span>
      <NSpace v-if="status && !loading && !error" class="actions">
        <NButton v-if="!status.enabled && !setup" size="small" type="primary" :loading="busy" @click="beginEnroll">{{ t('settings.totp.begin') }}</NButton>
        <NButton v-if="status.enabled" size="small" :disabled="busy || codes.length > 0" @click="chooseAction('rotate')">{{ t('settings.totp.rotate') }}</NButton>
        <NButton v-if="status.enabled && !status.required" size="small" type="error" :disabled="busy" @click="chooseAction('disable')">{{ t('settings.totp.disable') }}</NButton>
      </NSpace>
    </div>
    <NAlert v-if="error" type="error" :bordered="false" class="space">{{ t('settings.totp.errorPaused', { error }) }}</NAlert>
    <NAlert v-if="status?.enabled && status.recoveryLeft <= 2" type="warning" :bordered="false" class="space">
      {{ t('settings.totp.lowRecovery', { count: status.recoveryLeft }) }}
    </NAlert>
    <NAlert v-if="skewBad" type="warning" :bordered="false" class="space">
      {{ t('settings.totp.skew', { seconds: skewSec ?? '' }) }}
    </NAlert>
    <div v-if="setup" class="section">
      <p class="muted">{{ t('settings.totp.setupIntro') }}</p>
      <NFormItem :label="t('settings.totp.secret')"><NSpace align="center"><code class="mono">{{ setup.grouped }}</code><NButton size="small" @click="copyText(setup.secret)">{{ t('settings.totp.copySecret') }}</NButton></NSpace></NFormItem>
      <NFormItem :label="t('settings.totp.code')"><NInput v-model:value="enrollCode" :placeholder="t('settings.totp.codePlaceholder')" inputmode="numeric" :disabled="busy || !status || loading" maxlength="6" style="max-width:220px" @keyup.enter="confirmEnroll" /></NFormItem>
      <NSpace><NButton type="primary" :loading="busy" :disabled="!status || loading || !/^\d{6}$/.test(enrollCode)" @click="confirmEnroll">{{ t('settings.totp.confirmEnable') }}</NButton><NButton :disabled="busy" @click="setup = null; enrollCode = ''">{{ t('common.cancel') }}</NButton></NSpace>
    </div>
    <div v-if="action" class="section">
      <NAlert :type="action === 'rotate' ? 'warning' : 'error'" :bordered="false">
        {{ action === 'rotate' ? t('settings.totp.rotateWarning') : t('settings.totp.disableWarning') }}
      </NAlert>
      <NFormItem :label="t('settings.totp.currentPassword')" class="space"><NInput v-model:value="password" type="password" autocomplete="current-password" show-password-on="click" :disabled="busy || !status || loading" style="max-width:360px" /></NFormItem>
      <NFormItem v-if="action === 'rotate'" :label="t('settings.totp.proof')"><NInput v-model:value="proof" autocomplete="one-time-code" :disabled="busy || !status || loading" :placeholder="t('settings.totp.proofPlaceholder')" style="max-width:360px" /></NFormItem>
      <NSpace><NButton :type="action === 'disable' ? 'error' : 'primary'" :loading="busy" :disabled="!status || loading || !password || (action === 'rotate' && !proof)" @click="confirmAction">{{ action === 'rotate' ? t('settings.totp.confirmRotate') : t('settings.totp.disableAndSignOut') }}</NButton><NButton :disabled="busy" @click="chooseAction(null)">{{ t('common.cancel') }}</NButton></NSpace>
    </div>
    <div v-if="codes.length" class="section">
      <NAlert type="success" :bordered="false"><I18nText k="settings.totp.codesNotice"><template #saveNow><b>{{ t('settings.totp.saveNow', { count: codes.length }) }}</b></template></I18nText></NAlert>
      <div class="codes mono"><span v-for="code in codes" :key="code">{{ code }}</span></div>
      <NSpace><NButton size="small" @click="copyText(codes.join('\n'))">{{ t('settings.totp.copyAll') }}</NButton><NButton size="small" @click="codes = []">{{ t('settings.totp.savedAck') }}</NButton></NSpace>
    </div>
  </NCard>
</template>

<style scoped>
.card { border-radius:var(--r); box-shadow:var(--shadow); margin-bottom:16px; }
.status { display:flex; align-items:center; gap:10px; flex-wrap:wrap; } .actions { margin-left:auto; }
.muted { color:var(--muted); font-size:var(--fs-sm); } .space { margin-top:14px; }
.section { margin-top:16px; padding-top:16px; border-top:1px solid var(--border); }
.codes { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:8px 16px; margin:14px 0; }
code, .codes { user-select:all; }
</style>
