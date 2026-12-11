<script setup lang="ts">
import { NAlert, NButton, NCheckbox, NSkeleton } from 'naive-ui';
import RefreshButton from '../../components/RefreshButton.vue';
import DashboardSummary from './DashboardSummary.vue';
import DashboardCloud from './DashboardCloud.vue';
import DashboardResources from './DashboardResources.vue';
import DashboardUsage from './DashboardUsage.vue';
import FieldHelp from '../../components/FieldHelp.vue';
import DashboardInstances from './DashboardInstances.vue';
import DashboardEvents from './DashboardEvents.vue';
import AuditRecentPanel from '../audit/AuditRecentPanel.vue';
import { can } from '../../api/permissions';
import { useDashboard } from './useDashboard';
import { available, duration, time } from './format';
import { t } from '../../i18n/index.ts';
const { snapshot, busy, error, auto, refresh, setAuto } = useDashboard();
</script>

<template>
  <div class="dashboard">
    <div class="dashboard-bar">
      <div><h2>{{ t('dashboard.title') }}</h2></div>
      <div class="dashboard-controls"><NCheckbox :checked="auto" @update:checked="setAuto">{{ t('dashboard.autoRefresh') }}</NCheckbox><RefreshButton :loading="busy" :label="t('dashboard.refreshLabel')" @click="refresh" /></div>
    </div>
    <NAlert v-if="error" type="error" :bordered="false" role="alert">
      {{ snapshot ? t('dashboard.errorStale', { error }) : t('dashboard.errorLine', { error }) }}
      <div><NButton size="small" :loading="busy" @click="refresh">{{ t('dashboard.reload') }}</NButton></div>
    </NAlert>
    <template v-if="snapshot">
      <p v-if="!auto" class="dashboard-notice">{{ t('dashboard.autoPaused') }}</p>
      <div class="dashboard-meta"><span>{{ snapshot.scope === 'all' ? t('dashboard.scopeAll') : t('dashboard.scopeAssigned') }}</span><span>{{ t('dashboard.managerUptime', { duration: duration(snapshot.managerUptimeSec) }) }}</span><span>{{ t('dashboard.updatedAt', { time: time(snapshot.generatedAt) }) }}<FieldHelp><p>{{ t('dashboard.readTimeHelp') }}</p><p>{{ t('dashboard.lastSampleHelp', { time: time(available(snapshot.field)?.lastReportedAt) }) }}</p></FieldHelp></span></div>
      <DashboardSummary :snapshot="snapshot" />
      <div class="dashboard-chart-row"><DashboardResources :snapshot="snapshot" /><DashboardUsage :snapshot="snapshot" /></div>
      <DashboardCloud :snapshot="snapshot" />
      <div class="dashboard-columns"><DashboardInstances :section="snapshot.instances" /><DashboardEvents :section="snapshot.alerts" /></div>
      <AuditRecentPanel v-if="can('system:manage')" :refresh-key="snapshot.generatedAt" />
    </template>
    <div v-else-if="busy" class="dashboard-skeleton" :aria-label="t('dashboard.loadingAria')" aria-busy="true"><NSkeleton v-for="n in 4" :key="n" height="140px" /></div>
    <section v-else class="dashboard-panel"><p class="dashboard-notice">{{ t('dashboard.empty') }}</p></section>
  </div>
</template>

<style>
.dashboard { display: flex; flex-direction: column; gap: 16px; }
.dashboard-bar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; }
.dashboard-bar h2 { margin: 0 0 4px; font-size: var(--fs-xl); font-weight: 600; }
.dashboard-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.dashboard-meta { display: flex; flex-wrap: wrap; gap: 4px 20px; color: var(--text-2); font-size: var(--fs-xs); }
.dashboard-chart-row { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr); gap: 16px; align-items: stretch; }
.dashboard-columns { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; align-items: start; }
.dashboard-panel { background: var(--surface); border: 1px solid var(--border); border-radius: var(--r); padding: 20px; min-width: 0; }
.dashboard-heading { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
.dashboard-heading h3 { margin: 0; font-size: var(--fs-lg); font-weight: 600; }
.dashboard-link { display: inline-flex; align-items: center; gap: 4px; min-height: 30px; padding: 4px 8px; border: 1px solid var(--input-border); border-radius: var(--rs); color: var(--primary); font-size: var(--fs-xs); line-height: 1.5; text-decoration: none; max-width: 100%; }
.dashboard-link:hover { border-color: var(--primary); background: var(--l-primary); }
.dashboard-link:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.dashboard-note { color: var(--text-2); font-size: var(--fs-xs); margin: 8px 0; overflow-wrap: anywhere; }
.dashboard-notice { color: var(--text-2); font-size: var(--fs-sm); margin: 12px 0; overflow-wrap: anywhere; }
.dashboard-skeleton { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
@media (max-width: 1100px) { .dashboard-columns, .dashboard-chart-row { grid-template-columns: 1fr; } }
@media (max-width: 520px) { .dashboard-panel { padding: 16px; } .dashboard-skeleton { grid-template-columns: 1fr; } }
</style>
