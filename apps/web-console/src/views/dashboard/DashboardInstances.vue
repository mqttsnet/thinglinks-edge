<script setup lang="ts">
import { computed } from 'vue';
import FieldHelp from '../../components/FieldHelp.vue';
import type { DashboardSection, DashboardInstances } from '../../api/dashboard-types';
import { available, healthLabel, orderedInstances, sectionNotice, time } from './format';
import { t } from '../../i18n/index.ts';
const props = defineProps<{ section: DashboardSection<DashboardInstances> }>();
const data = computed(() => available(props.section));
const rows = computed(() => orderedInstances(data.value?.items ?? []));
</script>

<template>
  <section class="dashboard-panel">
    <div class="dashboard-heading"><h3>{{ t('dashboard.instances.title') }}<FieldHelp>{{ t('dashboard.instances.help') }}</FieldHelp></h3><RouterLink class="dashboard-link" to="/instances">{{ t('dashboard.instances.viewAll') }}</RouterLink></div>
    <p v-if="!data" class="dashboard-notice">{{ sectionNotice(section) }}</p>
    <template v-else>
      <p v-if="data.healthStale" class="dashboard-notice">{{ t('dashboard.instances.stale', { time: time(data.healthSampledAt) }) }}</p>
      <p v-if="!rows.length" class="dashboard-notice">{{ t('dashboard.instances.empty') }}</p>
      <ul v-else class="instance-list">
        <li v-for="item in rows" :key="item.id">
          <div class="identity"><strong>{{ item.name || item.id }}</strong><span class="mono">{{ item.id }}</span></div>
          <span class="status" :class="item.health">{{ healthLabel(item.health) }}</span>
          <RouterLink class="dashboard-link" :to="{ name: 'logs', params: { id: item.id } }">{{ t('dashboard.instances.viewLogs') }}</RouterLink>
        </li>
      </ul>
      <p v-if="data.hasMore" class="dashboard-note">{{ t('dashboard.instances.partial') }}</p>
    </template>
  </section>
</template>

<style scoped>
.instance-list { list-style: none; padding: 0; margin: 0; }
.instance-list li { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.instance-list li:last-child { border-bottom: 0; }
.identity { flex: 1; min-width: 100px; display: flex; flex-direction: column; overflow-wrap: anywhere; }
.identity strong { font-size: var(--fs-sm); font-weight: 600; }
.identity span { color: var(--text-2); font-size: var(--fs-xs); }
.status { font-size: var(--fs-xs); padding: 2px 8px; border-radius: var(--rs); color: var(--text-2); background: var(--grey100); }
.healthy { color: var(--success); background: var(--l-success); }
.down { color: var(--error); background: var(--l-error); }
.degraded { color: var(--warning); background: var(--l-warning); }
</style>
