<script setup lang="ts">
import { computed } from 'vue';
import type { DashboardSnapshot } from '../../api/dashboard-types';
import TrendChart from '../../components/TrendChart.vue';
import FieldHelp from '../../components/FieldHelp.vue';
import { available, sectionNotice } from './format';
import { t } from '../../i18n/index.ts';
const props = defineProps<{ snapshot: DashboardSnapshot }>();
const host = computed(() => available(props.snapshot.host));
const trend = computed(() => available(props.snapshot.trend));
const timestamps = computed(() => trend.value?.points.map((point) => point.t) ?? []);
const series = computed(() => [
  { key: 'load', name: t('dashboard.resource.cpu'), color: 'var(--chart-1)', values: trend.value?.points.map((p) => p.loadPercent) ?? [] },
  { key: 'mem', name: t('dashboard.resource.memory'), color: 'var(--chart-2)', values: trend.value?.points.map((p) => host.value?.memReliable ? p.memPercent : null) ?? [] },
  { key: 'disk', name: t('dashboard.resource.disk'), color: 'var(--chart-3)', values: trend.value?.points.map((p) => p.diskPercent) ?? [] },
]);
const emptyText = computed(() => {
  if (!trend.value) return sectionNotice(props.snapshot.trend);
  if (!trend.value.enabled) return t('dashboard.trend.disabled');
  return t('dashboard.trend.waiting');
});
</script>

<template>
  <section class="dashboard-panel resources">
    <div class="dashboard-heading"><h3>{{ t('dashboard.trend.title') }}<FieldHelp><p>{{ t('dashboard.trend.help1') }}</p><p>{{ t('dashboard.trend.help2') }}</p></FieldHelp></h3><RouterLink class="dashboard-link" to="/health">{{ t('dashboard.trend.viewHealth') }}</RouterLink></div>
    <div class="trend-meta"><span>{{ t('dashboard.trend.window') }}</span><span v-if="trend?.enabled">{{ t('dashboard.trend.interval', { sec: trend.intervalSec }) }}</span><span v-if="host">{{ t('dashboard.trend.cores', { count: host.cpuCount }) }}</span></div>
    <p v-if="!host" class="dashboard-notice">{{ sectionNotice(snapshot.host) }}</p>
    <p v-else-if="!host.memReliable" class="dashboard-notice">{{ t('dashboard.trend.memUnreliable') }}</p>
    <TrendChart :timestamps="timestamps" :series="series" unit="%" :height="252" :empty-text="emptyText" />
  </section>
</template>

<style scoped>
.resources { min-width: 0; }
.resources .dashboard-heading { margin-bottom: 8px; }
.trend-meta { display: flex; gap: 16px; flex-wrap: wrap; font-size: var(--fs-xs); color: var(--text-2); margin-bottom: 8px; }
</style>
