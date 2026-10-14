<script setup lang="ts">
import { computed } from 'vue';
import type { DashboardSnapshot } from '../../api/dashboard-types';
import DashboardMetric from './DashboardMetric.vue';
import { available, sectionNotice } from './format';
const props = defineProps<{ snapshot: DashboardSnapshot }>();
const instances = computed(() => available(props.snapshot.instances));
const field = computed(() => available(props.snapshot.field));
const alerts = computed(() => available(props.snapshot.alerts));
const instanceSegments = computed(() => instances.value ? [
  { label: '运行', value: instances.value.running, color: 'var(--chart-1)' },
  { label: '停止', value: instances.value.stopped, color: 'var(--muted)' },
  { label: '其他', value: instances.value.total - instances.value.running - instances.value.stopped, color: 'var(--warning)' },
] : null);
const deviceSegments = computed(() => field.value ? [
  { label: '在线', value: field.value.devices.online, color: 'var(--success)' },
  { label: '离线', value: field.value.devices.offline, color: 'var(--error)' },
  { label: '待确认', value: field.value.devices.unknown, color: 'var(--muted)' },
] : null);
const pointSegments = computed(() => field.value ? [
  { label: '正常', value: field.value.tags.good, color: 'var(--success)' },
  { label: '异常', value: field.value.tags.bad, color: 'var(--error)' },
  { label: '未知', value: field.value.tags.unknown, color: 'var(--muted)' },
] : null);
const instanceDetail = computed(() => !instances.value ? sectionNotice(props.snapshot.instances)
  : instances.value.healthStale ? '探针已过期，健康待确认'
  : instances.value.abnormal ? `${instances.value.abnormal} 个异常或降级` : '');
</script>

<template>
  <div class="metrics">
    <DashboardMetric title="运行中实例" icon="M3 4h14v5H3ZM3 12h14v5H3ZM6 6.5h.01M6 14.5h.01" :value="instances?.running ?? null" :unit="instances ? `/ ${instances.total} 个` : '个'" :segments="instanceSegments"
                     :detail="instanceDetail" :attention="!!instances?.abnormal || !!instances?.healthStale" to="/instances" action="查看实例"
                     help="环图按容器运行、停止、其他状态分组。停止不等于故障；健康由容器、应用与流程探针共同判断。" />
    <DashboardMetric title="在线现场设备" icon="M6 3h8v4h3v9H3V7h3ZM7 10v3M13 10v3M1 9h2M17 9h2" :value="field?.devices.online ?? null" :unit="field ? `/ ${field.devices.total} 台` : '台'" :segments="deviceSegments"
                     :detail="field ? '' : sectionNotice(snapshot.field)" :attention="!!field?.devices.offline" :to="snapshot.field.state === 'forbidden' ? undefined : '/field'" action="查看设备"
                     help="仅统计当前范围的已纳管设备。已停止实例不显示为在线；无法确认来源的设备保留待确认。" />
    <DashboardMetric title="已纳管点位" icon="M3 15V9m5 6V4m5 11v-7m4 7V2M2 18h16" :value="field?.tags.total ?? null" unit="个" :segments="pointSegments"
                     :detail="field ? '' : sectionNotice(snapshot.field)" :attention="!!field?.tags.bad" :to="snapshot.field.state === 'forbidden' ? undefined : '/field'" action="查看点位"
                     help="环图为点位最近上报的质量，不是实时采集成功率。历史正常质量不代表设备当前仍在线；不同服务中的同名属性独立计数。" />
    <DashboardMetric title="活动运维告警" icon="M5 8a5 5 0 0 1 10 0v5l2 2H3l2-2ZM8 18h4" :value="alerts?.active ?? null" unit="个"
                     :detail="alerts ? `${alerts.enabled ? '检测开启' : '检测关闭'} · ${alerts.pending} 条待上报` : sectionNotice(snapshot.alerts)"
                     :attention="!!alerts?.active || !!alerts?.queueFull" :to="snapshot.alerts.state === 'forbidden' ? undefined : '/settings?tab=alerts'" action="查看告警"
                     help="活动告警统计尚未恢复的运维问题；待上报为本地事件队列积压。检测关闭后保留原有状态。" />
  </div>
</template>

<style scoped>
.metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
@media (max-width: 1400px) { .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 580px) { .metrics { grid-template-columns: 1fr; } }
</style>
