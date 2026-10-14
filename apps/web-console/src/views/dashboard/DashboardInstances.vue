<script setup lang="ts">
import { computed } from 'vue';
import FieldHelp from '../../components/FieldHelp.vue';
import type { DashboardSection, DashboardInstances } from '../../api/dashboard-types';
import { available, healthLabel, orderedInstances, sectionNotice, time } from './format';
const props = defineProps<{ section: DashboardSection<DashboardInstances> }>();
const data = computed(() => available(props.section));
const rows = computed(() => orderedInstances(data.value?.items ?? []));
</script>

<template>
  <section class="dashboard-panel">
    <div class="dashboard-heading"><h3>实例运行情况<FieldHelp>异常优先显示。停止是运行状态，不自动认定为故障；完整诊断请前往健康监测。</FieldHelp></h3><RouterLink class="dashboard-link" to="/instances">查看全部实例 →</RouterLink></div>
    <p v-if="!data" class="dashboard-notice">{{ sectionNotice(section) }}</p>
    <template v-else>
      <p v-if="data.healthStale" class="dashboard-notice">健康探针数据已过期，状态待确认；最近探针：{{ time(data.healthSampledAt) }}。</p>
      <p v-if="!rows.length" class="dashboard-notice">当前范围尚无实例。可前往实例页创建或联系管理员分配。</p>
      <ul v-else class="instance-list">
        <li v-for="item in rows" :key="item.id">
          <div class="identity"><strong>{{ item.name || item.id }}</strong><span class="mono">{{ item.id }}</span></div>
          <span class="status" :class="item.health">{{ healthLabel(item.health) }}</span>
          <RouterLink class="dashboard-link" :to="{ name: 'logs', params: { id: item.id } }">查看日志 →</RouterLink>
        </li>
      </ul>
      <p v-if="data.hasMore" class="dashboard-note">仅展示部分实例</p>
    </template>
  </section>
</template>

<style scoped>
.instance-list { list-style: none; padding: 0; margin: 0; }
.instance-list li { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.instance-list li:last-child { border-bottom: 0; }
.identity { flex: 1; min-width: 100px; display: flex; flex-direction: column; overflow-wrap: anywhere; }
.identity strong { font-size: 13px; font-weight: 600; }
.identity span { color: var(--text-2); font-size: 11px; }
.status { font-size: 12px; padding: 2px 8px; border-radius: var(--rs); color: var(--text-2); background: var(--grey100); }
.healthy { color: var(--success); background: var(--l-success); }
.down { color: var(--error); background: var(--l-error); }
.degraded { color: var(--warning); background: var(--l-warning); }
</style>
