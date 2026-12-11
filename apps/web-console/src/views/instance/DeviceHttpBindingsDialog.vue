<script setup lang="ts">
import { ref, watch } from 'vue';
import {
  NAlert, NButton, NForm, NFormItem, NInput, NInputNumber, NModal, NSpace, useDialog, useMessage,
} from 'naive-ui';
import { api, ApiError, basePath } from '../../api/client';
import type { DeviceHttpBinding, Instance } from '../../api/types';
import { deviceIngressUrl, validateDeviceHttpForm, type DeviceHttpForm } from './device-http-config';
import { t } from '../../i18n/index.ts';

const shown = ref(false);
const instance = ref<Instance>();
const bindings = ref<DeviceHttpBinding[]>([]);
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const oneTimeSecret = ref('');
const secretBinding = ref('');
const form = ref<DeviceHttpForm>({ id: '', targetPath: '', deviceId: '', maxBodyBytes: 1048576, rateLimitPerMinute: 60 });
let viewGeneration = 0;
const ingressUrl = (id: string) => deviceIngressUrl(id, basePath, window.location.origin);
const message = useMessage();
const dialog = useDialog();

function resetForm(value: Instance) {
  form.value = {
    id: '',
    targetPath: `${value.adminRoot.replace(/\/$/, '')}/api/telemetry`,
    deviceId: '', maxBodyBytes: 1048576, rateLimitPerMinute: 60,
  };
}

async function load() {
  if (!instance.value) return;
  const target = instance.value.id; const generation = viewGeneration;
  loading.value = true; error.value = '';
  try { const result = await api.deviceHttpBindings(target); if (generation === viewGeneration) bindings.value = result.bindings; }
  catch (e) { if (generation === viewGeneration) error.value = e instanceof ApiError ? e.message : t('instances.deviceHttp.loadFailed'); }
  finally { if (generation === viewGeneration) loading.value = false; }
}

async function create() {
  if (!instance.value || saving.value) return;
  const target = instance.value; const generation = viewGeneration;
  error.value = validateDeviceHttpForm(form.value, target.adminRoot);
  if (error.value) return;
  if (oneTimeSecret.value) { error.value = t('instances.deviceHttp.saveSecretFirst'); return; }
  saving.value = true; error.value = ''; oneTimeSecret.value = '';
  try {
    const result = await api.createDeviceHttpBinding(target.id, {
      id: form.value.id.trim(), targetPath: form.value.targetPath.trim(), deviceId: form.value.deviceId.trim(),
      maxBodyBytes: form.value.maxBodyBytes!, rateLimitPerMinute: form.value.rateLimitPerMinute!,
    });
    if (generation !== viewGeneration) return;
    oneTimeSecret.value = result.secret;
    secretBinding.value = result.binding.id;
    message.success(t('instances.deviceHttp.created'));
    resetForm(target);
    await load();
  } catch (e) { error.value = e instanceof ApiError ? e.message : t('instances.deviceHttp.createFailed'); }
  finally { saving.value = false; }
}

function rotate(binding: DeviceHttpBinding) {
  if (!instance.value || saving.value || oneTimeSecret.value) return;
  const target = instance.value.id; const generation = viewGeneration;
  dialog.warning({
    title: t('instances.deviceHttp.rotateTitle', { device: binding.deviceId }),
    content: t('instances.deviceHttp.rotateBody'),
    positiveText: t('instances.deviceHttp.rotateConfirm'), negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      if (generation !== viewGeneration || !shown.value) return;
      if (saving.value || oneTimeSecret.value) return false;
      saving.value = true;
      try {
        const result = await api.rotateDeviceHttpBinding(target, binding.id);
        if (generation !== viewGeneration) return;
        oneTimeSecret.value = result.secret;
        secretBinding.value = binding.id;
        message.success(t('instances.deviceHttp.rotated'));
      } catch (e) { error.value = e instanceof ApiError ? e.message : t('instances.deviceHttp.rotateFailed'); }
      finally { saving.value = false; }
    },
  });
}

function remove(binding: DeviceHttpBinding) {
  if (!instance.value || saving.value || oneTimeSecret.value) return;
  const target = instance.value.id; const generation = viewGeneration;
  dialog.warning({
    title: t('instances.deviceHttp.removeTitle', { device: binding.deviceId }),
    content: t('instances.deviceHttp.removeBody'),
    positiveText: t('common.delete'), negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      if (generation !== viewGeneration || !shown.value) return;
      if (saving.value || oneTimeSecret.value) return false;
      saving.value = true;
      try {
        await api.deleteDeviceHttpBinding(target, binding.id);
        if (generation !== viewGeneration) return;
        bindings.value = bindings.value.filter(item => item.id !== binding.id);
        message.success(t('instances.deviceHttp.removed'));
      } catch (e) { error.value = e instanceof ApiError ? e.message : t('instances.deviceHttp.removeFailed'); }
      finally { saving.value = false; }
    },
  });
}

function revalidate(binding: DeviceHttpBinding) {
  if (!instance.value || saving.value || oneTimeSecret.value) return;
  const target = instance.value.id; const generation = viewGeneration;
  dialog.warning({
    title: t('instances.deviceHttp.revalidateTitle', { device: binding.deviceId }),
    content: t('instances.deviceHttp.revalidateBody'),
    positiveText: t('instances.deviceHttp.revalidateConfirm'), negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      if (generation !== viewGeneration || !shown.value) return;
      if (saving.value || oneTimeSecret.value) return false;
      saving.value = true;
      try {
        await api.revalidateDeviceHttpBinding(target, binding.id);
        message.success(t('instances.deviceHttp.revalidated'));
        await load();
      } catch (e) { error.value = e instanceof ApiError ? e.message : t('instances.deviceHttp.revalidateFailed'); }
      finally { saving.value = false; }
    },
  });
}

async function open(value: Instance) {
  if (saving.value) return;
  viewGeneration++; bindings.value = []; oneTimeSecret.value = ''; secretBinding.value = '';
  instance.value = value; resetForm(value); shown.value = true; await load();
}
watch(shown, value => { if (!value) { viewGeneration++; oneTimeSecret.value = ''; secretBinding.value = ''; error.value = ''; } });
defineExpose({ open });
</script>

<template>
  <NModal v-model:show="shown" preset="card" :title="t('instances.deviceHttp.title')" style="width: min(760px, calc(100vw - 32px))"
    :closable="!saving && !oneTimeSecret" :mask-closable="!saving && !oneTimeSecret" :close-on-esc="!saving && !oneTimeSecret">
    <p class="intro">{{ t('instances.deviceHttp.intro', { name: instance?.name ?? '' }) }}</p>
    <p class="intro">{{ t('instances.deviceHttp.introFlow') }}</p>
    <NAlert v-if="instance && !instance.running" type="info" :bordered="false" style="margin-bottom: 12px">{{ t('instances.deviceHttp.stopped') }}</NAlert>
    <NAlert v-if="error" type="error" :bordered="false" style="margin-bottom: 12px">{{ error }}</NAlert>
    <NAlert v-if="oneTimeSecret" type="warning" :bordered="false" style="margin-bottom: 12px">
      <div>{{ t('instances.deviceHttp.secretOnce', { binding: secretBinding }) }}</div>
      <code class="secret">{{ oneTimeSecret }}</code>
      <NButton size="small" style="margin-top: 8px" @click="oneTimeSecret = ''; secretBinding = ''">{{ t('instances.deviceHttp.secretSaved') }}</NButton>
    </NAlert>
    <div class="bindings" :class="{ muted: loading }">
      <div v-if="loading" role="status">{{ t('instances.deviceHttp.loading') }}</div>
      <div v-else-if="!bindings.length && !error">{{ t('instances.deviceHttp.empty') }}</div>
      <div v-for="binding in bindings" :key="binding.id" class="binding">
        <div class="binding-main">
          <b>{{ binding.deviceId }}</b><span class="mono">{{ binding.id }}</span>
          <span v-if="binding.requiresRebind" class="rebind">{{ t('instances.deviceHttp.requiresRebind') }}</span>
          <span class="muted">{{ binding.targetPath }}</span>
          <span class="endpoint">{{ t('instances.deviceHttp.endpoint') }}<code>{{ ingressUrl(binding.id) }}</code></span>
          <span class="muted">{{ t('instances.deviceHttp.limits', { rate: binding.rateLimitPerMinute, size: Math.round(binding.maxBodyBytes / 1024) }) }}</span>
        </div>
        <NSpace :size="4">
          <NButton size="small" :disabled="saving || !!oneTimeSecret" @click="revalidate(binding)">{{ t('instances.deviceHttp.revalidate') }}</NButton>
          <NButton size="small" :disabled="saving || !!oneTimeSecret" @click="rotate(binding)">{{ t('instances.deviceHttp.rotate') }}</NButton>
          <NButton size="small" quaternary type="error" :disabled="saving || !!oneTimeSecret" @click="remove(binding)">{{ t('common.delete') }}</NButton>
        </NSpace>
      </div>
    </div>
    <NForm label-placement="top" class="form" :disabled="saving || !!oneTimeSecret" @submit.prevent="create">
      <div class="two-columns">
        <NFormItem :label="t('instances.deviceHttp.bindingId')" required><NInput v-model:value="form.id" placeholder="meter-a" :aria-label="t('instances.deviceHttp.bindingId')" /></NFormItem>
        <NFormItem :label="t('instances.deviceHttp.deviceId')" required><NInput v-model:value="form.deviceId" placeholder="meter-a" :aria-label="t('instances.deviceHttp.deviceId')" /></NFormItem>
      </div>
      <NFormItem :label="t('instances.deviceHttp.targetPath')" required>
        <NInput v-model:value="form.targetPath" class="mono" :aria-label="t('instances.deviceHttp.targetPath')" :placeholder="`${instance?.adminRoot}api/telemetry`" />
        <template #feedback>{{ t('instances.deviceHttp.targetPathHint', { path: `${instance?.adminRoot ?? ''}api/telemetry` }) }}</template>
      </NFormItem>
      <div class="two-columns">
        <NFormItem :label="t('instances.deviceHttp.maxBodyBytes')" style="flex:1"><NInputNumber v-model:value="form.maxBodyBytes" :min="1024" :max="8388608" style="width:100%" /></NFormItem>
        <NFormItem :label="t('instances.deviceHttp.rateLimit')" style="flex:1"><NInputNumber v-model:value="form.rateLimitPerMinute" :min="1" :max="6000" style="width:100%" /></NFormItem>
      </div>
    </NForm>
    <details class="guide"><summary>{{ t('instances.deviceHttp.guideTitle') }}</summary>
      <p>{{ t('instances.deviceHttp.guideHeaders') }}</p>
      <p>{{ t('instances.deviceHttp.guideSign') }}</p>
      <pre>{{ t('instances.deviceHttp.guideFields') }}</pre>
      <p>{{ t('instances.deviceHttp.guideNonce') }}</p>
    </details>
    <template #footer><NSpace justify="end"><NButton :disabled="saving || !!oneTimeSecret" @click="shown = false">{{ t('common.close') }}</NButton><NButton type="primary" :loading="saving" :disabled="loading || !!oneTimeSecret" @click="create">{{ t('instances.deviceHttp.createBinding') }}</NButton></NSpace></template>
  </NModal>
</template>

<style scoped>
.intro { margin: 0 0 14px; color: var(--text-2); line-height: 1.6; }
.bindings { min-height: 46px; margin: 0 0 18px; border: 1px solid var(--border); border-radius: var(--rs); padding: 8px 10px; }
.binding { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; padding: 8px 0; border-bottom: 1px solid var(--border); }
.binding:last-child { border-bottom: 0; }
.binding-main { display: flex; align-items: center; gap: 9px; flex: 1; min-width: 0; flex-wrap: wrap; }
.binding-main .muted { overflow-wrap: anywhere; }
.muted { color: var(--muted); }
.rebind { color: var(--warning); }
.secret { display: block; margin-top: 6px; word-break: break-all; user-select: all; }
.form { border-top: 1px solid var(--border); padding-top: 14px; }
.mono :deep(input) { font-family: var(--mono); }
.two-columns { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.endpoint { flex-basis: 100%; overflow-wrap: anywhere; user-select: text; }
.guide { font-size: var(--fs-xs); line-height: 1.6; }
.guide summary { cursor: pointer; color: var(--primary); }
.guide pre { white-space: pre-wrap; }
@media (max-width: 520px) { .two-columns { grid-template-columns: 1fr; gap: 0; } }
</style>
