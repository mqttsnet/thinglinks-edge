<script setup lang="ts">
import { computed } from 'vue';
import type { DashboardSnapshot } from '../../api/dashboard-types';
import FieldHelp from '../../components/FieldHelp.vue';
import { available, bytes, duration, percent, sectionNotice } from './format';
const props = defineProps<{ snapshot: DashboardSnapshot }>();
const cloud = computed(() => available(props.snapshot.cloud));
const spool = computed(() => available(props.snapshot.spool));
const cloudLabel = computed(() => cloud.value ? ({ unconfigured: '未配置', disabled: '已停用', offline: '已离线', connecting: '连接中', online: '已连接' })[cloud.value.state] : '未知');
const policy = { 'drop-oldest': '丢最旧', 'drop-newest': '丢最新', 'stop-accepting': '停止接收' };
const replayText = computed(() => spool.value?.replay ? (spool.value.replay.reason || (spool.value.replay.running ? '正在补传' : '补传暂停')) : '补传状态未知');
</script>

<template>
  <section class="dashboard-panel cloud-panel">
    <div class="dashboard-heading"><h3>云端链路与缓存<FieldHelp><p>MQTT 发布/失败为本次 Manager 运行累计次数。发布成功不代表云端已入库；发布失败不等于数据丢失。</p><p>缓存按报文批次计数。补传速率和剩余时间来自实际样本；写盘状态未知时尚无成功写盘证据。</p></FieldHelp></h3><RouterLink class="dashboard-link" to="/cloud">查看云连接 →</RouterLink></div>
    <div class="cloud-grid">
      <div class="cloud-connection">
        <div class="cloud-path" :class="{ online: cloud?.state === 'online' }">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M5 3h14v7H5ZM5 14h14v7H5ZM8 6.5h1M8 17.5h1" /></svg>
          <span class="connection-line" /><span class="cloud-indicator" />
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M7 19h10a4 4 0 0 0 .8-7.9A6 6 0 0 0 6.2 9 5 5 0 0 0 7 19Z" /></svg>
        </div>
        <div class="cloud-status"><strong>{{ cloudLabel }}</strong><span v-if="cloud?.configured" class="security">{{ cloud.secure ? 'TLS' : '未启用 TLS' }}</span></div>
        <p v-if="!cloud" class="dashboard-notice">{{ sectionNotice(snapshot.cloud) }}</p>
        <dl v-else class="counts"><div><dt>MQTT 已发布</dt><dd class="num">{{ cloud.published }} <small>次</small></dd></div><div><dt>发布失败</dt><dd class="num" :class="{ danger: cloud.failed > 0 }">{{ cloud.failed }} <small>次</small></dd></div></dl>
      </div>
      <div class="cloud-cache">
        <p v-if="!spool" class="dashboard-notice">{{ sectionNotice(snapshot.spool) }}</p>
        <template v-else>
          <div class="queue"><span>待补传</span><strong class="num">{{ spool.pending }} <small>批</small></strong><span class="capacity-number num">{{ percent(spool.usagePercent) }}</span></div>
          <div class="capacity" role="meter" aria-label="补传缓存占用" :aria-valuenow="Math.round(spool.usagePercent)" aria-valuemin="0" :aria-valuemax="Math.max(100, Math.round(spool.usagePercent))"><i :style="{ width: `${Math.min(100, Math.max(0, spool.usagePercent))}%` }" :class="{ full: spool.full }" /></div>
          <div class="cache-meta"><span>{{ bytes(spool.bytes) }} / {{ bytes(spool.maxBytes) }}</span><span>满额：{{ policy[spool.policy] }}</span></div>
          <p v-if="spool.writeHealth !== 'healthy' || spool.full" class="dashboard-notice" :class="{ danger: spool.writeHealth === 'failed' || spool.full }">{{ spool.writeHealth === 'failed' ? '写盘异常' : spool.writeHealth === 'unknown' ? '写盘待确认' : '' }}<span v-if="spool.full"> · 缓存已满</span></p>
          <div class="replay"><span>{{ replayText }}</span><b v-if="spool.replay?.ratePerSec !== null && spool.replay?.ratePerSec !== undefined" class="num">{{ spool.replay.ratePerSec.toFixed(1) }} 批/秒</b><span v-if="spool.replay?.etaSec !== null && spool.replay?.etaSec !== undefined">预计 {{ duration(spool.replay.etaSec) }}</span></div>
          <p v-if="spool.droppedOldest || spool.droppedNewest || spool.rejected" class="dashboard-notice danger">本次丢弃 {{ spool.droppedOldest + spool.droppedNewest }} 批 · 拒收 {{ spool.rejected }} 批</p>
        </template>
        <RouterLink v-if="snapshot.spool.state !== 'forbidden'" class="dashboard-link" to="/settings?tab=data">查看数据策略 →</RouterLink>
      </div>
    </div>
  </section>
</template>

<style scoped>
.cloud-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 28px; }
.cloud-path { display: flex; gap: 8px; align-items: center; color: var(--muted); max-width: 240px; margin-bottom: 12px; }
.cloud-path svg { width: 36px; height: 36px; flex: none; }
.connection-line { flex: 1; border-top: 2px dashed var(--input-border); }
.cloud-indicator { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
.online .connection-line { border-color: var(--success); border-top-style: solid; }
.online .cloud-indicator { background: var(--success); }
.cloud-path.online { color: var(--primary); }
.cloud-status { display: flex; gap: 12px; align-items: center; }
.cloud-status strong { font-size: 17px; font-weight: 600; }
.security { font-size: 11px; color: var(--text-2); background: var(--grey100); padding: 2px 6px; border-radius: var(--rs); }
.counts { display: flex; flex-wrap: wrap; gap: 16px 32px; margin: 16px 0 0; }
.counts dt { color: var(--text-2); font-size: 12px; }
.counts dd { margin: 4px 0; font-size: 22px; font-weight: 600; }
.counts small, .queue small { font-size: 12px; font-weight: 400; }
.queue { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px 12px; }
.queue span { color: var(--text-2); font-size: 12px; }
.queue strong { font-size: 28px; }
.queue .capacity-number { margin-left: auto; color: var(--primary); font-weight: 600; }
.capacity { height: 8px; overflow: hidden; background: var(--border); border-radius: var(--rs); margin: 12px 0 8px; }
.capacity i { display: block; height: 100%; background: var(--primary); }
.capacity i.full { background: var(--error); }
.cache-meta, .replay { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 12px; color: var(--text-2); margin-bottom: 12px; }
.cache-meta { justify-content: space-between; }
.replay b { color: var(--text); font-weight: 500; }
.danger { color: var(--error); }
@media (max-width: 700px) { .cloud-grid { grid-template-columns: 1fr; gap: 20px; } .cloud-cache { border-top: 1px solid var(--border); padding-top: 16px; } }
</style>
