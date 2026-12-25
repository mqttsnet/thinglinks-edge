<script setup lang="ts">
import { ref, watch } from 'vue';
import { NModal, NButton, NAlert, NSpin, NEmpty } from 'naive-ui';
import { api } from '../api/client';
import { useProduct } from './useProduct';
import type { ProductReleaseResult } from './types';
import ReleaseNotes from '../components/ReleaseNotes.vue';
import { formatTime, t, serverText } from '../i18n/index.ts';

const props = defineProps<{ show: boolean; version: string; notes: string }>();
const emit = defineEmits<{ 'update:show': [value: boolean] }>();
const { product } = useProduct();
const result = ref<ProductReleaseResult | null>(null);
const busy = ref(false);
let generation = 0;
async function load() {
  const current = ++generation;
  busy.value = true;
  try {
    const response = await api.productReleases();
    if (current === generation) result.value = response;
  } catch {
    if (current === generation) result.value = { state: 'error', releases: [], checkedAt: '', message: t('about.releases.loadFailed') };
  } finally { if (current === generation) busy.value = false; }
}
watch(() => props.show, show => {
  if (show) void load();
  else { generation++; busy.value = false; }
});
const date = (value: string) => formatTime(value, 'date', '');
</script>

<template>
  <NModal :show="show" preset="card" style="width: min(800px, calc(100vw - 32px))" :title="t('about.releases.title')" @update:show="emit('update:show', $event)">
    <div class="release-intro">
      <span>{{ version ? t('about.releases.installed', { version }) : t('about.releases.installedUnknown') }}</span>
      <a v-if="product?.releasesUrl" :href="product.releasesUrl" target="_blank" rel="noopener noreferrer">{{ t('about.releases.releasesPage') }} ↗</a>
    </div>
    <div class="release-scroll" :aria-busy="busy">
      <NSpin v-if="busy" class="loading" size="small"><template #description>{{ t('about.releases.loading') }}</template></NSpin>
      <NAlert v-else-if="result?.state !== 'ready'" :type="result?.state === 'disabled' ? 'info' : 'warning'" :bordered="false">
        {{ serverText(result?.message) }}
        <NButton v-if="result?.state === 'error'" size="small" class="retry" @click="load">{{ t('common.retry') }}</NButton>
      </NAlert>
      <NEmpty v-else-if="!result.releases.length" :description="t('about.releases.empty')" />
      <template v-else>
        <p class="source">{{ t('about.releases.source', { repository: product?.githubRepository ?? '', count: result.releases.length }) }}</p>
        <article v-for="release in result.releases" :key="release.tag" class="release-card">
          <div class="release-head">
            <h3>{{ release.tag }}</h3><span v-if="release.prerelease" class="preview">{{ t('about.releases.prerelease') }}</span>
            <time>{{ date(release.publishedAt) }}</time>
            <a :href="release.url" target="_blank" rel="noopener noreferrer">{{ t('about.releases.details') }} ↗</a>
          </div>
          <p v-if="release.name && release.name !== release.tag" class="release-name">{{ release.name }}</p>
          <ReleaseNotes v-if="release.body" :source="release.body" />
          <p v-else class="source">{{ t('about.releases.noNotes') }}</p>
          <p v-if="release.truncated" class="source">{{ t('about.releases.truncated') }}</p>
        </article>
      </template>
      <details v-if="notes" class="installed-notes">
        <summary>{{ t('about.releases.installedNotes', { version }) }}</summary>
        <ReleaseNotes :source="notes" />
      </details>
    </div>
    <template #footer><div class="dialog-footer"><NButton @click="emit('update:show', false)">{{ t('common.close') }}</NButton></div></template>
  </NModal>
</template>

<style scoped>
.release-intro, .release-head { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.release-intro { color: var(--text-2); margin-bottom: 18px; justify-content: space-between; }
.release-scroll { max-height: 65vh; overflow-y: auto; overflow-wrap: anywhere; }
.loading { display: flex; justify-content: center; padding: 40px; }
.source { color: var(--muted); font-size: var(--fs-xs); }
.release-card { border: 1px solid var(--border); border-radius: var(--rs); padding: 20px; margin-bottom: 16px; }
.release-head h3 { font-size: var(--fs-md); margin: 0; padding: 3px 10px; border-radius: 20px; background: var(--grey100); }
.release-head time { color: var(--muted); margin-left: auto; font-size: var(--fs-xs); }
.preview { font-size: var(--fs-xs); color: var(--warning); }
.release-name { font-weight: 600; }
a { color: var(--primary); text-decoration: none; }
a:hover { text-decoration: underline; }
.retry { margin-left: 12px; }
.installed-notes { margin-top: 20px; border-top: 1px solid var(--border); padding-top: 16px; }
summary { cursor: pointer; margin-bottom: 12px; }
.dialog-footer { text-align: right; }
</style>
