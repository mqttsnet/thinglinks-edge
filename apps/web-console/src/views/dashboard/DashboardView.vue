<script setup lang="ts">
import { NAlert, NButton, NCheckbox, NSkeleton } from 'naive-ui';
import RefreshButton from '../../components/RefreshButton.vue';
import DashboardSummary from './DashboardSummary.vue';
import DashboardCloud from './DashboardCloud.vue';
import DashboardResources from './DashboardResources.vue';
import DashboardRadar from './DashboardRadar.vue';
import FieldHelp from '../../components/FieldHelp.vue';
import DashboardInstances from './DashboardInstances.vue';
import DashboardEvents from './DashboardEvents.vue';
import AuditRecentPanel from '../audit/AuditRecentPanel.vue';
import { can } from '../../api/permissions';
import { useDashboard } from './useDashboard';
import { available, duration, time } from './format';
const { snapshot, busy, error, auto, refresh, setAuto } = useDashboard();
</script>

<template>
  <div class="dashboard">
    <div class="dashboard-bar">
      <div><h2>仪表盘</h2></div>
      <div class="dashboard-controls"><NCheckbox :checked="auto" @update:checked="setAuto">每 15 秒刷新</NCheckbox><RefreshButton :loading="busy" label="刷新仪表盘" @click="refresh" /></div>
    </div>
    <NAlert v-if="error" type="error" :bordered="false" role="alert">
      {{ error }}。<template v-if="snapshot">下方保留上次读取的数据，不能代表当前状态。</template>
      <div><NButton size="small" :loading="busy" @click="refresh">重新读取</NButton></div>
    </NAlert>
    <template v-if="snapshot">
      <p v-if="!auto" class="dashboard-notice">自动刷新已暂停</p>
      <div class="dashboard-meta"><span>{{ snapshot.scope === 'all' ? '实例与设备：全部范围' : '实例与设备：仅已授权范围' }}</span><span>Manager 已运行 {{ duration(snapshot.managerUptimeSec) }}</span><span>更新于 {{ time(snapshot.generatedAt) }}<FieldHelp><p>仪表盘读取时间不等于设备采样时间。</p><p>最近设备采样：{{ time(available(snapshot.field)?.lastReportedAt) }}，以设备上报为准。</p></FieldHelp></span></div>
      <DashboardSummary :snapshot="snapshot" />
      <div class="dashboard-chart-row"><DashboardResources :snapshot="snapshot" /><DashboardRadar :snapshot="snapshot" /></div>
      <DashboardCloud :snapshot="snapshot" />
      <div class="dashboard-columns"><DashboardInstances :section="snapshot.instances" /><DashboardEvents :section="snapshot.alerts" /></div>
      <AuditRecentPanel v-if="can('system:manage')" :refresh-key="snapshot.generatedAt" />
    </template>
    <div v-else-if="busy" class="dashboard-skeleton" aria-label="正在读取仪表盘" aria-busy="true"><NSkeleton v-for="n in 4" :key="n" height="140px" /></div>
    <section v-else class="dashboard-panel"><p class="dashboard-notice">尚未读取到仪表盘数据。请点击刷新重试。</p></section>
  </div>
</template>

<style>
.dashboard { display: flex; flex-direction: column; gap: 16px; }
.dashboard-bar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; }
.dashboard-bar h2 { margin: 0 0 4px; color: var(--primary); font-size: 23px; font-weight: 650; }
.dashboard-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.dashboard-meta { display: flex; flex-wrap: wrap; gap: 4px 20px; color: var(--text-2); font-size: 12px; }
.dashboard-chart-row { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr); gap: 16px; align-items: stretch; }
.dashboard-columns { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; align-items: start; }
.dashboard-panel { background: var(--surface); border: 1px solid var(--border); border-radius: var(--r); padding: 20px; min-width: 0; }
.dashboard-heading { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
.dashboard-heading h3 { margin: 0; font-size: 15px; font-weight: 600; }
.dashboard-link { display: inline-flex; align-items: center; gap: 4px; min-height: 30px; padding: 4px 8px; border: 1px solid var(--input-border); border-radius: var(--rs); color: var(--primary); font-size: 12px; line-height: 1.5; text-decoration: none; max-width: 100%; }
.dashboard-link:hover { border-color: var(--primary); background: var(--l-primary); }
.dashboard-link:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.dashboard-note { color: var(--text-2); font-size: 12px; margin: 8px 0; overflow-wrap: anywhere; }
.dashboard-notice { color: var(--text-2); font-size: 13px; margin: 12px 0; overflow-wrap: anywhere; }
.dashboard-skeleton { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
@media (max-width: 1100px) { .dashboard-columns, .dashboard-chart-row { grid-template-columns: 1fr; } }
@media (max-width: 520px) { .dashboard-panel { padding: 16px; } .dashboard-skeleton { grid-template-columns: 1fr; } }
</style>
