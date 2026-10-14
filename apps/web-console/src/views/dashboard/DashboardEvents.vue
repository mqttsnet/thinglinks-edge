<script setup lang="ts">
import { computed } from 'vue';
import FieldHelp from '../../components/FieldHelp.vue';
import type { DashboardAlerts, DashboardSection } from '../../api/dashboard-types';
import { available, sectionNotice, time } from './format';
const props = defineProps<{ section: DashboardSection<DashboardAlerts> }>();
const data = computed(() => available(props.section));
const phases = { triggered: '触发', recovered: '恢复', test: '测试' };
const deliveries = { local: '仅本地', pending: '待上报', published: 'MQTT 已发布' };
</script>

<template>
  <section class="dashboard-panel">
    <div class="dashboard-heading"><h3>最近运维事件<FieldHelp>MQTT 已发布不代表云端入库或通知送达。活动告警仅在获得有效恢复证据后解除。</FieldHelp></h3><RouterLink v-if="section.state !== 'forbidden'" class="dashboard-link" to="/settings?tab=alerts">查看全部事件 →</RouterLink></div>
    <p v-if="!data" class="dashboard-notice">{{ sectionNotice(section) }}</p>
    <template v-else>
      <p v-if="!data.enabled" class="dashboard-notice">告警检测已关闭；以下为保留的事件。</p>
      <p v-if="data.queueFull" class="dashboard-notice danger">事件队列已满，请检查上报连接及处理积压。</p>
      <p v-if="data.samplingError" class="dashboard-notice danger">检测异常：{{ data.samplingError }}</p>
      <p v-else-if="!data.lastSampleAt" class="dashboard-notice">尚未完成首次告警检测。</p>
      <p v-if="!data.recent.length" class="dashboard-notice">尚无运维事件记录。</p>
      <ol v-else class="event-list">
        <li v-for="event in data.recent" :key="event.id">
          <div><span class="phase" :class="event.phase">{{ phases[event.phase] }}</span><span>{{ deliveries[event.delivery] }}</span></div>
          <p>{{ event.message }}</p><time :datetime="event.occurredAt">{{ time(event.occurredAt) }}</time>
        </li>
      </ol>
      <p v-if="data.lastSampleAt" class="dashboard-note">最近检测 {{ time(data.lastSampleAt) }}</p>
    </template>
  </section>
</template>

<style scoped>
.event-list { list-style: none; margin: 0; padding: 0; }
.event-list li { padding: 12px 0; border-bottom: 1px solid var(--border); }
.event-list li:last-child { border-bottom: 0; }
.event-list li > div { display: flex; gap: 8px; align-items: center; font-size: 11px; color: var(--text-2); }
.event-list p { margin: 6px 0; font-size: 13px; overflow-wrap: anywhere; }
.event-list time { color: var(--text-2); font-size: 11px; }
.phase { padding: 2px 8px; border-radius: var(--rs); color: var(--text-2); background: var(--grey100); }
.triggered { color: var(--error); background: var(--l-error); }
.recovered { color: var(--success); background: var(--l-success); }
.danger { color: var(--error); }
</style>
