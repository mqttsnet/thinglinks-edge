<script setup lang="ts">
import { computed } from 'vue';
import FieldHelp from '../../components/FieldHelp.vue';
import type { DashboardAlerts, DashboardSection } from '../../api/dashboard-types';
import { available, sectionNotice, time } from './format';
import { t, serverText } from '../../i18n/index.ts';
const props = defineProps<{ section: DashboardSection<DashboardAlerts> }>();
const data = computed(() => available(props.section));
</script>

<template>
  <section class="dashboard-panel">
    <div class="dashboard-heading"><h3>{{ t('dashboard.events.title') }}<FieldHelp>{{ t('dashboard.events.help') }}</FieldHelp></h3><RouterLink v-if="section.state !== 'forbidden'" class="dashboard-link" to="/settings?tab=alerts">{{ t('dashboard.events.viewAll') }}</RouterLink></div>
    <p v-if="!data" class="dashboard-notice">{{ sectionNotice(section) }}</p>
    <template v-else>
      <p v-if="!data.enabled" class="dashboard-notice">{{ t('dashboard.events.disabled') }}</p>
      <p v-if="data.queueFull" class="dashboard-notice danger">{{ t('dashboard.events.queueFull') }}</p>
      <p v-if="data.samplingError" class="dashboard-notice danger">{{ t('dashboard.events.samplingError', { error: data.samplingError }) }}</p>
      <p v-else-if="!data.lastSampleAt" class="dashboard-notice">{{ t('dashboard.events.notSampled') }}</p>
      <p v-if="!data.recent.length" class="dashboard-notice">{{ t('dashboard.events.empty') }}</p>
      <ol v-else class="event-list">
        <li v-for="event in data.recent" :key="event.id">
          <div><span class="phase" :class="event.phase">{{ t(`dashboard.events.phase.${event.phase}`) }}</span><span>{{ t(`dashboard.events.delivery.${event.delivery}`) }}</span></div>
          <p>{{ serverText(event.message) }}</p><time :datetime="event.occurredAt">{{ time(event.occurredAt) }}</time>
        </li>
      </ol>
      <p v-if="data.lastSampleAt" class="dashboard-note">{{ t('dashboard.events.lastSample', { time: time(data.lastSampleAt) }) }}</p>
    </template>
  </section>
</template>

<style scoped>
.event-list { list-style: none; margin: 0; padding: 0; }
.event-list li { padding: 12px 0; border-bottom: 1px solid var(--border); }
.event-list li:last-child { border-bottom: 0; }
.event-list li > div { display: flex; gap: 8px; align-items: center; font-size: var(--fs-xs); color: var(--text-2); }
.event-list p { margin: 6px 0; font-size: var(--fs-sm); overflow-wrap: anywhere; }
.event-list time { color: var(--text-2); font-size: var(--fs-xs); }
.phase { padding: 2px 8px; border-radius: var(--rs); color: var(--text-2); background: var(--grey100); }
.triggered { color: var(--error); background: var(--l-error); }
.recovered { color: var(--success); background: var(--l-success); }
.danger { color: var(--error); }
</style>
