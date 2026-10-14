<script setup lang="ts">
import { computed } from 'vue';
import type { DashboardSnapshot } from '../../api/dashboard-types';
import FieldHelp from '../../components/FieldHelp.vue';
import { available, percent } from './format';
import { radarModel } from './chart-model';
const props = defineProps<{ snapshot: DashboardSnapshot }>();
const axes = computed(() => {
  const host = available(props.snapshot.host);
  const spool = available(props.snapshot.spool);
  return [
    { label: 'CPU 负载', value: host?.loadPercent ?? null, reason: '未知' },
    { label: '内存', value: host?.memReliable ? host.memPercent : null, reason: host && !host.memReliable ? '读数不可靠' : '未知' },
    { label: '数据盘', value: host?.diskPercent ?? null, reason: '未知' },
    { label: '缓存', value: spool?.usagePercent ?? null, reason: '未知' },
  ];
});
const model = computed(() => radarModel(axes.value.map((axis) => axis.value)));
const known = computed(() => model.value.points.filter((point) => point !== null).length);
const description = computed(() => `资源占用，${axes.value.map((axis) => `${axis.label} ${axis.value === null ? axis.reason : percent(axis.value)}`).join('，')}`);
const rings = [25, 50, 75, 100].map((value) => radarModel([value, value, value, value]).polygon!);
</script>

<template>
  <section class="dashboard-panel radar-panel">
    <div class="dashboard-heading"><h3>资源占用<FieldHelp><p>四个维度均为实际百分比，不是健康评分。图形以 100% 为外圈；负载超过 100% 时仅图形封顶，数值保留真实读数。</p><p>CPU 是 1 分钟平均负载相对核数。数据盘是数据目录所在文件系统，缓存占比相对于配置容量；缺失或不可靠的指标留空，不补成 0。</p></FieldHelp></h3><span class="radar-coverage">{{ known }} / 4 项可用</span></div>
    <svg class="radar" viewBox="0 0 320 240" role="img" :aria-label="description">
      <polygon v-for="(ring, index) in rings" :key="index" :points="ring" fill="none" stroke="var(--chart-grid)" />
      <path d="M160 36V204M76 120H244" stroke="var(--chart-grid)" />
      <text x="165" y="39" class="radar-scale">100%</text>
      <polygon v-if="model.polygon" :points="model.polygon" fill="var(--primary)" fill-opacity=".14" stroke="var(--primary)" stroke-width="2" />
      <template v-for="(point, index) in model.points" :key="index"><circle v-if="point" :cx="point.x" :cy="point.y" r="4" :fill="point.clipped ? 'var(--error)' : 'var(--primary)'" stroke="var(--surface)" stroke-width="1.5" /></template>
      <text x="160" y="18" text-anchor="middle">CPU 负载</text><text x="254" y="125">内存</text><text x="160" y="231" text-anchor="middle">数据盘</text><text x="66" y="125" text-anchor="end">缓存</text>
    </svg>
    <dl class="radar-values"><div v-for="axis in axes" :key="axis.label"><dt>{{ axis.label }}</dt><dd class="num" :class="{ unavailable: axis.value === null, high: axis.value !== null && axis.value > 100 }">{{ axis.value === null ? axis.reason : percent(axis.value) }}</dd></div></dl>
    <p v-if="model.clipped" class="radar-warning">超出 100% 的维度已在外圈封顶。</p>
    <p v-else-if="known < 4" class="dashboard-note">缺项留空，未绘制完整面积。</p>
  </section>
</template>

<style scoped>
.radar-panel { display: flex; flex-direction: column; }
.radar-panel .dashboard-heading { margin-bottom: 0; }
.radar { width: 100%; max-width: 360px; align-self: center; display: block; }
.radar text { fill: var(--text-2); font-size: 12px; }
.radar text.radar-scale { fill: var(--muted); font-size: 10px; }
.radar-coverage { color: var(--text-2); font-size: 11px; }
.radar-values { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 16px; margin: 0; }
.radar-values div { display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: 12px; }
.radar-values dt { color: var(--text-2); }
.radar-values dd { margin: 0; font-weight: 600; }
.radar-values .unavailable { color: var(--muted); font-weight: 400; }
.radar-values .high, .radar-warning { color: var(--error); }
.radar-warning { font-size: 12px; margin: 8px 0 0; }
@media (max-width: 380px) { .radar-values { grid-template-columns: 1fr; } }
</style>
