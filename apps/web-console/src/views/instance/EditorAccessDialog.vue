<script setup lang="ts">
import { ref, watch } from 'vue';
import { NAlert, NButton, NForm, NFormItem, NInput, NModal, NSpace } from 'naive-ui';
import { api, ApiError } from '../../api/client';
import type { Instance } from '../../api/types';
import { t } from '../../i18n/index.ts';

const shown = ref(false);
const instance = ref<Instance>();
const password = ref('');
const error = ref('');
const busy = ref(false);

function open(value: Instance) {
  instance.value = value; password.value = ''; error.value = ''; shown.value = true;
}
watch(shown, value => { if (!value) password.value = ''; });

async function submit() {
  if (busy.value || !instance.value || !password.value) return;
  busy.value = true; error.value = '';
  try {
    const result = await api.unlockEditor(instance.value.id, password.value);
    password.value = '';
    window.location.assign(result.editorUrl);
  } catch (cause) {
    error.value = cause instanceof ApiError ? cause.message : t('instances.editorAccess.failed');
  } finally { busy.value = false; }
}
defineExpose({ open });
</script>

<template>
  <NModal v-model:show="shown" preset="card" :title="t('instances.editorAccess.title')" style="max-width: 440px"
    :mask-closable="!busy" :closable="!busy">
    <p>{{ t('instances.editorAccess.intro', { name: instance?.name ?? '' }) }}</p>
    <NAlert v-if="error" type="error" style="margin-bottom: 16px">{{ error }}</NAlert>
    <NForm @submit.prevent="submit">
      <NFormItem :label="t('instances.editorAccess.password')" required>
        <NInput v-model:value="password" type="password" show-password-on="click" autofocus
          autocomplete="current-password" :disabled="busy" :placeholder="t('instances.editorAccess.placeholder')" />
      </NFormItem>
      <p class="help">{{ t('instances.editorAccess.help') }}</p>
      <NSpace justify="end">
        <NButton :disabled="busy" @click="shown = false">{{ t('common.cancel') }}</NButton>
        <NButton type="primary" attr-type="submit" :loading="busy" :disabled="!password">{{ t('instances.editorAccess.submit') }}</NButton>
      </NSpace>
    </NForm>
  </NModal>
</template>

<style scoped>
.help { font-size: var(--fs-xs); color: var(--text-muted, #777); margin: 0 0 20px; }
</style>
