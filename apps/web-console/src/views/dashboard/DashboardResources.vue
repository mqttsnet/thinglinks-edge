<script setup lang="ts">
import { computed } from 'vue';
import type { DashboardSnapshot } from '../../api/dashboard-types';
import TrendChart from '../../components/TrendChart.vue';
import FieldHelp from '../../components/FieldHelp.vue';
import { available, sectionNotice } from './format';
const props = defineProps<{ snapshot: DashboardSnapshot }>();
const host = computed(() => available(props.snapshot.host));
const trend = computed(() => available(props.snapshot.trend));
const timestamps = computed(() => trend.value?.points.map((point) => point.t) ?? []);
const series = computed(() => [
  { key: 'load', name: 'CPU 负载', color: 'var(--chart-1)', values: trend.value?.points.map((p) => p.loadPercent) ?? [] },
  { key: 'mem', name: '内存', color: 'var(--chart-2)', values: trend.value?.points.map((p) => host.value?.memReliable ? p.memPercent : null) ?? [] },
  { key: 'disk', name: '数据盘', color: 'var(--chart-3)', values: trend.value?.points.map((p) => p.diskPercent) ?? [] },
]);
const emptyText = computed(() => {
  if (!trend.value) return sectionNotice(props.snapshot.trend);
  if (!trend.value.enabled) return '资源历史采样未启用';
  return '等待资源采样，重启后重新累计';
});
</script>

<template>
  <section class="dashboard-panel resources">
    <div class="dashboard-heading"><h3>资源趋势<FieldHelp><p>CPU 为 1 分钟平均负载相对核数，可超过 100%，不是瞬时利用率。内存不可确认时不画曲线；数据盘为数据目录所在文件系统。</p><p>运行环境可能是 Docker Linux 虚拟机，不等于 macOS 物理主机。趋势保存在 Manager 内存中，重启后清空。</p></FieldHelp></h3><RouterLink class="dashboard-link" to="/health">查看健康监测 →</RouterLink></div>
    <div class="trend-meta"><span>最近 10 分钟</span><span v-if="trend?.enabled">每 {{ trend.intervalSec }} 秒采样</span><span v-if="host">{{ host.cpuCount }} 核</span></div>
    <p v-if="!host" class="dashboard-notice">{{ sectionNotice(snapshot.host) }}</p>
    <p v-else-if="!host.memReliable" class="dashboard-notice">内存读数不可靠，暂不绘制。</p>
    <TrendChart :timestamps="timestamps" :series="series" unit="%" :height="252" :empty-text="emptyText" />
  </section>
</template>

<style scoped>
.resources { min-width: 0; }
.resources .dashboard-heading { margin-bottom: 8px; }
.trend-meta { display: flex; gap: 16px; flex-wrap: wrap; font-size: 12px; color: var(--text-2); margin-bottom: 8px; }
</style>
