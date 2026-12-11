<script setup lang="ts">
import { computed } from 'vue';
import { shareModel, type CountSegment } from './chart-model';
import { t } from '../../i18n/index.ts';
const props = defineProps<{ segments: CountSegment[] | null; label: string }>();
const model = computed(() => shareModel(props.segments));
const description = computed(() => model.value.state === 'unknown' ? t('dashboard.countBar.unknown', { label: props.label })
  : model.value.state === 'empty' ? t('dashboard.countBar.empty', { label: props.label })
  : t('dashboard.countBar.items', { label: props.label, items: props.segments?.map((item) => `${item.label} ${item.value}`).join(t('dashboard.countBar.separator')) ?? '' }));
</script>

<template>
  <div class="count-bar" role="img" :aria-label="description" :class="{ unknown: model.state === 'unknown' }">
    <i v-for="slice in model.slices" :key="slice.label" :style="{ width: `${slice.fraction * 100}%`, background: slice.color }" />
  </div>
</template>

<style scoped>
.count-bar { display: flex; height: 6px; border-radius: 3px; overflow: hidden; background: var(--grey100); gap: 2px; }
.count-bar i { display: block; height: 100%; min-width: 2px; }
.count-bar.unknown { background: repeating-linear-gradient(90deg, var(--grey100) 0 6px, transparent 6px 10px); }
</style>
