<script setup lang="ts">
import { NAlert, NButton, NTag } from 'naive-ui';
import type { CloudModelQueryResult } from '../../../api/types';
import { t } from '../../../i18n/index.ts';
defineProps<{
  result: CloudModelQueryResult | null; loading: boolean; error: string; stale: boolean;
  allowed: boolean; hasIdentity: boolean; disabled: boolean; issues: string[];
}>();
const emit = defineEmits<{ query: [] }>();
</script>

<template>
  <div class="model-assist">
    <div class="model-action">
      <NButton size="small" :loading="loading" :disabled="disabled || !allowed || !hasIdentity" @click="emit('query')">{{ t('templates.cloud.read') }}</NButton>
      <NTag size="small" :type="result ? 'info' : 'default'" :bordered="false">{{ t(result ? 'templates.cloud.candidatesLoaded' : 'templates.cloud.unverified') }}</NTag>
    </div>
    <p v-if="!allowed" class="hint">{{ t('templates.cloud.noPermission') }}</p>
    <p v-else-if="!hasIdentity" class="hint">{{ t('templates.cloud.needIdentity') }}</p>
    <p v-else-if="!result && !error" class="hint">{{ t(stale ? 'templates.cloud.stale' : 'templates.cloud.idle') }}</p>
    <NAlert v-if="error" type="warning" :bordered="false" class="model-alert">
      {{ t('templates.cloud.errorKept', { error }) }}
    </NAlert>
    <p v-if="result" class="hint">
      {{ result.model.productIdentification ? t('templates.cloud.product', { code: result.model.productIdentification }) : t('templates.cloud.productMissing') }}
      · {{ result.versionNo ? t('templates.cloud.version', { version: result.versionNo }) : t('templates.cloud.versionMissing') }}
      · {{ t('templates.cloud.services', { count: result.model.services?.length ?? 0 }) }}
    </p>
    <NAlert v-if="issues.length" type="warning" :bordered="false" class="model-alert">
      {{ t('templates.cloud.issuesIntro') }}
      <ul><li v-for="issue in issues.slice(0, 10)" :key="issue">{{ issue }}</li></ul>
      <p v-if="issues.length > 10">{{ t('templates.cloud.issuesTruncated', { count: issues.length }) }}</p>
    </NAlert>
  </div>
</template>

<style scoped>
.model-assist { margin: 0 0 16px; }
.model-action { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.hint { color: var(--text-2); font-size: var(--fs-xs); margin: 8px 0 0; overflow-wrap: anywhere; }
.model-alert { margin-top: 12px; }
ul { padding-left: 20px; margin: 4px 0 0; }
</style>
