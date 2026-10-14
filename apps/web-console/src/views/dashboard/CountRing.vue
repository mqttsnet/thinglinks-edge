<script setup lang="ts">
import { computed } from 'vue';
import { ringModel, type CountSegment } from './chart-model';
const props = defineProps<{ segments: CountSegment[] | null; label: string }>();
const model = computed(() => ringModel(props.segments));
const description = computed(() => model.value.state === 'unknown' ? `${props.label}：未知` : model.value.state === 'empty' ? `${props.label}：暂无数据，总数 0` : `${props.label}：${props.segments?.map((item) => `${item.label} ${item.value}`).join('，')}`);
</script>

<template>
  <svg class="count-ring" viewBox="0 0 88 88" role="img" :aria-label="description">
    <circle cx="44" cy="44" r="34" fill="none" stroke="var(--border)" stroke-width="9" />
    <circle v-for="arc in model.arcs" :key="arc.label" cx="44" cy="44" r="34" fill="none"
            :stroke="arc.color" stroke-width="9" pathLength="1" :stroke-dasharray="`${arc.fraction} 1`" :stroke-dashoffset="-arc.offset" transform="rotate(-90 44 44)" />
    <text x="44" y="47" text-anchor="middle">{{ model.state === 'unknown' ? '—' : model.state === 'empty' ? '0' : model.total }}</text>
  </svg>
</template>

<style scoped>
.count-ring { width: 76px; height: 76px; flex: none; }
.count-ring text { fill: var(--text-2); font: 500 14px var(--mono); }
</style>
