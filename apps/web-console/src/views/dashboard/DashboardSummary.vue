<script setup lang="ts">
import { computed } from 'vue';
import type { DashboardSnapshot } from '../../api/dashboard-types';
import DashboardMetric from './DashboardMetric.vue';
import { available, sectionNotice } from './format';
import { t } from '../../i18n/index.ts';
const props = defineProps<{ snapshot: DashboardSnapshot }>();
const instances = computed(() => available(props.snapshot.instances));
const field = computed(() => available(props.snapshot.field));
const alerts = computed(() => available(props.snapshot.alerts));
const instanceSegments = computed(() => instances.value ? [
  { label: t('dashboard.summary.running'), value: instances.value.running, color: 'var(--chart-1)' },
  { label: t('dashboard.summary.stopped'), value: instances.value.stopped, color: 'var(--muted)' },
  { label: t('dashboard.summary.other'), value: instances.value.total - instances.value.running - instances.value.stopped, color: 'var(--warning)' },
] : null);
const deviceSegments = computed(() => field.value ? [
  { label: t('dashboard.summary.online'), value: field.value.devices.online, color: 'var(--success)' },
  { label: t('dashboard.summary.offline'), value: field.value.devices.offline, color: 'var(--error)' },
  { label: t('dashboard.summary.unconfirmed'), value: field.value.devices.unknown, color: 'var(--muted)' },
] : null);
const pointSegments = computed(() => field.value ? [
  { label: t('dashboard.summary.good'), value: field.value.tags.good, color: 'var(--success)' },
  { label: t('dashboard.summary.bad'), value: field.value.tags.bad, color: 'var(--error)' },
  { label: t('dashboard.summary.unknown'), value: field.value.tags.unknown, color: 'var(--muted)' },
] : null);
const instanceDetail = computed(() => !instances.value ? sectionNotice(props.snapshot.instances)
  : instances.value.healthStale ? t('dashboard.summary.probeStale')
  : instances.value.abnormal ? t('dashboard.summary.abnormal', { count: instances.value.abnormal }) : '');
</script>

<template>
  <div class="metrics">
    <DashboardMetric :title="t('dashboard.summary.instancesTitle')" icon="M3 4h14v5H3ZM3 12h14v5H3ZM6 6.5h.01M6 14.5h.01" :value="instances?.running ?? null" :unit="instances ? t('dashboard.summary.countOfTotal', { total: instances.total }) : t('dashboard.summary.countUnit')" :segments="instanceSegments"
                     :detail="instanceDetail" :attention="!!instances?.abnormal || !!instances?.healthStale" to="/instances" :action="t('dashboard.summary.instancesAction')"
                     :help="t('dashboard.summary.instancesHelp')" />
    <DashboardMetric :title="t('dashboard.summary.devicesTitle')" icon="M6 3h8v4h3v9H3V7h3ZM7 10v3M13 10v3M1 9h2M17 9h2" :value="field?.devices.online ?? null" :unit="field ? t('dashboard.summary.deviceOfTotal', { total: field.devices.total }) : t('dashboard.summary.deviceUnit')" :segments="deviceSegments"
                     :detail="field ? '' : sectionNotice(snapshot.field)" :attention="!!field?.devices.offline" :to="snapshot.field.state === 'forbidden' ? undefined : '/field'" :action="t('dashboard.summary.devicesAction')"
                     :help="t('dashboard.summary.devicesHelp')" />
    <DashboardMetric :title="t('dashboard.summary.pointsTitle')" icon="M3 15V9m5 6V4m5 11v-7m4 7V2M2 18h16" :value="field?.tags.total ?? null" :unit="t('dashboard.summary.countUnit')" :segments="pointSegments"
                     :detail="field ? '' : sectionNotice(snapshot.field)" :attention="!!field?.tags.bad" :to="snapshot.field.state === 'forbidden' ? undefined : '/field'" :action="t('dashboard.summary.pointsAction')"
                     :help="t('dashboard.summary.pointsHelp')" />
    <DashboardMetric :title="t('dashboard.summary.alertsTitle')" icon="M5 8a5 5 0 0 1 10 0v5l2 2H3l2-2ZM8 18h4" :value="alerts?.active ?? null" :unit="t('dashboard.summary.countUnit')"
                     :detail="alerts ? t(alerts.enabled ? 'dashboard.summary.alertsDetailOn' : 'dashboard.summary.alertsDetailOff', { pending: alerts.pending }) : sectionNotice(snapshot.alerts)"
                     :attention="!!alerts?.active || !!alerts?.queueFull" :to="snapshot.alerts.state === 'forbidden' ? undefined : '/settings?tab=alerts'" :action="t('dashboard.summary.alertsAction')"
                     :help="t('dashboard.summary.alertsHelp')" />
  </div>
</template>

<style scoped>
.metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
@media (max-width: 1400px) { .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 580px) { .metrics { grid-template-columns: 1fr; } }
</style>
