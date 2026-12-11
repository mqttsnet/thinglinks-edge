<script setup lang="ts">
import { computed } from 'vue';
import { NInput, NSelect } from 'naive-ui';
import { categoryOptions } from '../template-model';
import type { TemplateFilters } from '../template-model';
import { t } from '../../../i18n/index.ts';
const props = defineProps<{ value: TemplateFilters; protocols: { label: string; value: string }[] }>();
const emit = defineEmits<{ 'update:value': [value: TemplateFilters] }>();
const sources = computed(() => [
  { label: t('templates.filters.allSources'), value: '' },
  { label: t('templates.filters.builtin'), value: 'builtin' },
  { label: t('templates.filters.mine'), value: 'custom' },
]);
const categories = computed(() => [{ label: t('templates.filters.allCategories'), value: '' }, ...categoryOptions()]);
function update(key: keyof TemplateFilters, value: string | null) { emit('update:value', { ...props.value, [key]: value ?? '' }); }
</script>

<template>
  <div class="filters">
    <NInput :value="value.search" :placeholder="t('templates.filters.search')" clearable :input-props="{ 'aria-label': t('templates.filters.searchAria') }" @update:value="update('search', $event)" />
    <NSelect :value="value.source" :options="sources" :aria-label="t('templates.filters.bySource')" @update:value="update('source', $event)" />
    <NSelect :value="value.category" :options="categories" :aria-label="t('templates.filters.byCategory')" @update:value="update('category', $event)" />
    <NSelect :value="value.protocol || null" :options="protocols" :placeholder="t('templates.filters.allProtocols')" clearable filterable :aria-label="t('templates.filters.byProtocol')" @update:value="update('protocol', $event)" />
  </div>
</template>

<style scoped>
.filters { display: grid; grid-template-columns: minmax(240px, 2fr) repeat(3, minmax(120px, 1fr)); gap: 12px; margin: 20px 0; }
@media (max-width: 1000px) { .filters { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 560px) { .filters { grid-template-columns: 1fr; } }
</style>
