<script setup lang="ts">
import { computed } from 'vue';
import type { DashboardSnapshot } from '../../api/dashboard-types';
import FieldHelp from '../../components/FieldHelp.vue';
import { available, bytes, duration, percent, sectionNotice } from './format';
import { t } from '../../i18n/index.ts';
import { replayReason } from '../cloud/outage-format.ts';
const props = defineProps<{ snapshot: DashboardSnapshot }>();
const cloud = computed(() => available(props.snapshot.cloud));
const spool = computed(() => available(props.snapshot.spool));
const cloudLabel = computed(() => cloud.value ? t(`dashboard.cloud.state.${cloud.value.state}`) : t('common.unknown'));
// 积压为 0 是最常见的情况，本地给出译文；其余原因按服务端原因码翻译，认不出的照原样转述
const replayText = computed(() => {
  const s = spool.value;
  if (!s?.replay) return t('dashboard.cloud.replayUnknown');
  if (s.pending === 0) return t('cloud.replay.nothingPending');
  return replayReason(s.replay) || (s.replay.running ? t('dashboard.cloud.replaying') : t('dashboard.cloud.replayPaused'));
});
</script>

<template>
  <section class="dashboard-panel cloud-panel">
    <div class="dashboard-heading"><h3>{{ t('dashboard.cloud.title') }}<FieldHelp><p>{{ t('dashboard.cloud.help1') }}</p><p>{{ t('dashboard.cloud.help2') }}</p></FieldHelp></h3><RouterLink class="dashboard-link" to="/cloud">{{ t('dashboard.cloud.viewCloud') }}</RouterLink></div>
    <div class="cloud-grid">
      <div class="cloud-connection">
        <div class="cloud-path" :class="{ online: cloud?.state === 'online' }">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M5 3h14v7H5ZM5 14h14v7H5ZM8 6.5h1M8 17.5h1" /></svg>
          <span class="connection-line" /><span class="cloud-indicator" />
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M7 19h10a4 4 0 0 0 .8-7.9A6 6 0 0 0 6.2 9 5 5 0 0 0 7 19Z" /></svg>
        </div>
        <div class="cloud-status"><strong>{{ cloudLabel }}</strong><span v-if="cloud?.configured" class="security">{{ cloud.secure ? 'TLS' : t('dashboard.cloud.tlsOff') }}</span></div>
        <p v-if="!cloud" class="dashboard-notice">{{ sectionNotice(snapshot.cloud) }}</p>
        <dl v-else class="counts"><div><dt>{{ t('dashboard.cloud.published') }}</dt><dd class="num">{{ cloud.published }} <small>{{ t('dashboard.cloud.timesUnit') }}</small></dd></div><div><dt>{{ t('dashboard.cloud.failed') }}</dt><dd class="num" :class="{ danger: cloud.failed > 0 }">{{ cloud.failed }} <small>{{ t('dashboard.cloud.timesUnit') }}</small></dd></div></dl>
      </div>
      <div class="cloud-cache">
        <p v-if="!spool" class="dashboard-notice">{{ sectionNotice(snapshot.spool) }}</p>
        <template v-else>
          <div class="queue"><span>{{ t('dashboard.cloud.pending') }}</span><strong class="num">{{ spool.pending }} <small>{{ t('dashboard.cloud.batchUnit') }}</small></strong><span class="capacity-number num">{{ percent(spool.usagePercent) }}</span></div>
          <div class="capacity" role="meter" :aria-label="t('dashboard.cloud.usageAria')" :aria-valuenow="Math.round(spool.usagePercent)" aria-valuemin="0" :aria-valuemax="Math.max(100, Math.round(spool.usagePercent))"><i :style="{ width: `${Math.min(100, Math.max(0, spool.usagePercent))}%` }" :class="{ full: spool.full }" /></div>
          <div class="cache-meta"><span>{{ bytes(spool.bytes) }} / {{ bytes(spool.maxBytes) }}</span><span>{{ t('dashboard.cloud.whenFull', { policy: t(`dashboard.cloud.policy.${spool.policy}`) }) }}</span></div>
          <p v-if="spool.writeHealth !== 'healthy' || spool.full" class="dashboard-notice" :class="{ danger: spool.writeHealth === 'failed' || spool.full }">{{ spool.writeHealth === 'failed' ? t('dashboard.cloud.writeFailed') : spool.writeHealth === 'unknown' ? t('dashboard.cloud.writeUnknown') : '' }}<span v-if="spool.full"> · {{ t('dashboard.cloud.full') }}</span></p>
          <div class="replay"><span>{{ replayText }}</span><b v-if="spool.replay?.ratePerSec !== null && spool.replay?.ratePerSec !== undefined" class="num">{{ t('dashboard.cloud.rate', { rate: spool.replay.ratePerSec.toFixed(1) }) }}</b><span v-if="spool.replay?.etaSec !== null && spool.replay?.etaSec !== undefined">{{ t('dashboard.cloud.eta', { duration: duration(spool.replay.etaSec) }) }}</span></div>
          <p v-if="spool.droppedOldest || spool.droppedNewest || spool.rejected" class="dashboard-notice danger">{{ t('dashboard.cloud.dropped', { dropped: spool.droppedOldest + spool.droppedNewest, rejected: spool.rejected }) }}</p>
        </template>
        <RouterLink v-if="snapshot.spool.state !== 'forbidden'" class="dashboard-link" to="/settings?tab=data">{{ t('dashboard.cloud.viewPolicy') }}</RouterLink>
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
.cloud-status strong { font-size: var(--fs-lg); font-weight: 600; }
.security { font-size: var(--fs-xs); color: var(--text-2); background: var(--grey100); padding: 2px 6px; border-radius: var(--rs); }
.counts { display: flex; flex-wrap: wrap; gap: 16px 32px; margin: 16px 0 0; }
.counts dt { color: var(--text-2); font-size: var(--fs-xs); }
.counts dd { margin: 4px 0; font-size: var(--fs-xl); font-weight: 600; }
.counts small, .queue small { font-size: var(--fs-xs); font-weight: 400; }
.queue { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px 12px; }
.queue span { color: var(--text-2); font-size: var(--fs-xs); }
.queue strong { font-size: var(--fs-2xl); }
.queue .capacity-number { margin-left: auto; color: var(--primary); font-weight: 600; }
.capacity { height: 8px; overflow: hidden; background: var(--border); border-radius: var(--rs); margin: 12px 0 8px; }
.capacity i { display: block; height: 100%; background: var(--primary); }
.capacity i.full { background: var(--error); }
.cache-meta, .replay { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: var(--fs-xs); color: var(--text-2); margin-bottom: 12px; }
.cache-meta { justify-content: space-between; }
.replay b { color: var(--text); font-weight: 500; }
.danger { color: var(--error); }
@media (max-width: 700px) { .cloud-grid { grid-template-columns: 1fr; gap: 20px; } .cloud-cache { border-top: 1px solid var(--border); padding-top: 16px; } }
</style>
