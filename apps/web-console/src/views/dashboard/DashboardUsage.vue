<script setup lang="ts">
import { computed } from 'vue';
import type { DashboardSnapshot } from '../../api/dashboard-types';
import FieldHelp from '../../components/FieldHelp.vue';
import { available, percent } from './format';
import { meterModel } from './chart-model';
import { t, serverText } from '../../i18n/index.ts';
const props = defineProps<{ snapshot: DashboardSnapshot }>();
const rows = computed(() => {
  const host = available(props.snapshot.host);
  const spool = available(props.snapshot.spool);
  return [
    { label: t('dashboard.resource.cpu'), value: host?.loadPercent ?? null, reason: t('common.unknown') },
    { label: t('dashboard.resource.memory'), value: host?.memReliable ? host.memPercent : null, reason: host && !host.memReliable ? t('dashboard.usage.unreliable') : t('common.unknown') },
    { label: t('dashboard.resource.disk'), value: host?.diskPercent ?? null, reason: t('common.unknown') },
    { label: t('dashboard.resource.spool'), value: spool?.usagePercent ?? null, reason: t('common.unknown') },
  ].map((row) => ({ ...row, meter: meterModel(row.value) }));
});
</script>

<template>
  <section class="dashboard-panel usage-panel">
    <div class="dashboard-heading"><h3>{{ t('dashboard.usage.title') }}<FieldHelp><p>{{ t('dashboard.usage.help1') }}</p><p>{{ t('dashboard.usage.help2') }}</p></FieldHelp></h3></div>
    <ul class="meters">
      <li v-for="row in rows" :key="row.label">
        <div class="meter-head"><span>{{ row.label }}</span><b class="num" :class="row.meter ? row.meter.level : 'unavailable'">{{ row.meter ? percent(row.meter.value) : serverText(row.reason) }}</b></div>
        <div class="meter-track" role="meter" :aria-label="row.label" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="row.meter?.fill">
          <i v-if="row.meter" :class="row.meter.level" :style="{ width: `${row.meter.fill}%` }" />
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.usage-panel { display: flex; flex-direction: column; }
.meters { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 18px; }
.meter-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-size: var(--fs-sm); color: var(--text-2); margin-bottom: 6px; }
.meter-head b { color: var(--text); font-weight: 600; }
.meter-head b.warn { color: var(--warning); }
.meter-head b.high { color: var(--error); }
.meter-head b.unavailable { color: var(--muted); font-weight: 400; }
.meter-track { height: 8px; border-radius: 4px; background: var(--grey100); overflow: hidden; }
.meter-track i { display: block; height: 100%; border-radius: 4px; background: var(--primary); transition: width .3s; }
.meter-track i.warn { background: var(--warning); }
.meter-track i.high { background: var(--error); }
</style>
