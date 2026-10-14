<script setup lang="ts">
import FieldHelp from '../../components/FieldHelp.vue';
import CountRing from './CountRing.vue';
import type { CountSegment } from './chart-model';
defineProps<{
  title: string; icon: string; value: number | null; unit: string; detail?: string; help?: string;
  to?: string | undefined; action?: string; attention?: boolean; segments?: CountSegment[] | null;
}>();
</script>

<template>
  <section class="metric" :class="{ attention }">
    <div class="metric-heading"><span class="metric-icon"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="icon" /></svg></span><h3>{{ title }}</h3><FieldHelp v-if="help">{{ help }}</FieldHelp></div>
    <div class="metric-body"><div class="value num"><strong>{{ value === null ? '—' : value.toLocaleString('zh-CN') }}</strong><span>{{ unit }}</span></div><CountRing v-if="segments !== undefined" :segments="segments" :label="title" /></div>
    <ul v-if="segments" class="mini-legend"><li v-for="item in segments" :key="item.label"><i :style="{ background: item.color }" /><span>{{ item.label }}</span><b class="num">{{ item.value }}</b></li></ul>
    <p v-if="detail" class="metric-detail">{{ detail }}</p>
    <RouterLink v-if="to" class="dashboard-link" :to="to">{{ action || '查看详情' }} <span aria-hidden="true">→</span></RouterLink>
  </section>
</template>

<style scoped>
.metric { min-width: 0; background: var(--surface); border: 1px solid var(--border); border-radius: var(--r); padding: 16px; display: flex; flex-direction: column; gap: 12px; }
.metric-heading { display: flex; align-items: center; gap: 8px; }
.metric h3 { margin: 0; color: var(--text-2); font-size: 13px; font-weight: 500; }
.metric-icon { display: grid; place-items: center; width: 28px; height: 28px; border-radius: var(--rs); background: var(--l-primary); color: var(--primary); flex: none; }
.metric-icon svg { width: 18px; height: 18px; }
.metric-body { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 76px; }
.value { display: flex; gap: 4px; align-items: baseline; flex-wrap: wrap; min-width: 0; }
.value strong { font-size: 30px; line-height: 1.2; font-weight: 650; overflow-wrap: anywhere; }
.value span { color: var(--text-2); font-size: 12px; }
.mini-legend { list-style: none; padding: 0; margin: 0; display: flex; flex-wrap: wrap; gap: 4px 12px; }
.mini-legend li { display: flex; align-items: center; gap: 4px; font-size: 11px; color: var(--text-2); }
.mini-legend i { width: 6px; height: 6px; border-radius: 50%; flex: none; }
.mini-legend b { color: var(--text); font-weight: 500; }
.metric-detail { margin: 0; color: var(--text-2); font-size: 12px; overflow-wrap: anywhere; }
.metric .dashboard-link { margin-top: auto; align-self: flex-start; }
.attention { border-color: var(--warning); }
.attention .metric-detail { color: var(--error); }
</style>
