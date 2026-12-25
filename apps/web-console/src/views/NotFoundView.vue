<script setup lang="ts">
import { NButton, NEmpty } from 'naive-ui';
import { useRouter } from 'vue-router';
import { t } from '../i18n/index.ts';

const router = useRouter();
</script>

<template>
  <NEmpty :description="t('common.pageNotFound')" class="not-found">
    <template #extra>
      <NButton size="small" type="primary" @click="router.push({ name: 'dashboard' })">{{ t('common.goDashboard') }}</NButton>
    </template>
  </NEmpty>
</template>

<style scoped>
.not-found { padding: 80px 0; }
</style>
