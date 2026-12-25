<script setup lang="ts">
/**
 * 健康监测。
 *
 * 看板要回答的从来不只是「此刻好不好」，而是「这段时间发生过什么」——
 * 纯数字看板看不出内存在缓慢爬升，也看不出凌晨那次短暂重启。
 * 所以每一项都配了时间维度：宿主三项资源一张趋势图，每个实例一条状态带
 * 加三条曲线（CPU / 内存 / 探针延迟）。
 *
 * 两个数据源分工明确：
 *   `/api/health`  —— 此刻的三层探针，每 5 秒现探一次
 *   `/api/metrics` —— 后台采样攒下的历史，纯读内存，刷曲线不加探针压力
 */
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { useRouter } from 'vue-router';
import {
  NCard, NTag, NSpin, NEmpty, NAlert, NButton, NRadioGroup, NRadioButton, useMessage,
} from 'naive-ui';
import { api, ApiError } from '../../api/client';
import type {
  InstanceHealth, HostStats, HealthSummary, MetricsSeries, MetricsRange,
} from '../../api/types';
import TrendChart, { type TrendSeries } from '../../components/TrendChart.vue';
import RingGauge from '../../components/RingGauge.vue';
import StatusStrip from '../../components/StatusStrip.vue';
import FieldHelp from '../../components/FieldHelp.vue';
import RefreshButton from '../../components/RefreshButton.vue';
import { createRefreshTask } from '../../api/refresh-task';
import { acquisitionLabel, failingDevicesLabel, instanceUptimeLabel } from './health-status';
import { can } from '../../api/permissions';
import { t, type Key, serverText } from '../../i18n/index.ts';
import I18nText from '../../i18n/I18nText.ts';

const router = useRouter();
const message = useMessage();

const summary = ref<HealthSummary | null>(null);
const host = ref<HostStats | null>(null);
const list = ref<InstanceHealth[]>([]);
const loading = ref(true);
const manualRefreshing = ref(false);
const healthError = ref('');
const trendError = ref('');
const healthTask = createRefreshTask();
const trendTask = createRefreshTask();

const RANGE_LABELS: Record<MetricsRange, Key> = {
  '10m': 'health.range.m10', '1h': 'health.range.h1', '6h': 'health.range.h6', '24h': 'health.range.h24',
};
const RANGES = computed(() => (Object.keys(RANGE_LABELS) as MetricsRange[])
  .map((value) => ({ value, label: t(RANGE_LABELS[value]) })));
const range = ref<MetricsRange>('1h');
const trend = ref<MetricsSeries | null>(null);

let healthTimer: number | undefined;
let trendTimer: number | undefined;

function refresh(quiet = false): Promise<void> {
  return healthTask.run(async current => {
    try {
      const r = await api.health();
      if (!current()) return;
      summary.value = r.summary; host.value = r.host; list.value = r.instances;
      healthError.value = '';
    } catch (e) {
      if (current()) {
        healthError.value = e instanceof ApiError ? e.message : t('health.loadFailed');
        if (!quiet) message.error(healthError.value);
      }
    } finally { if (current()) loading.value = false; }
  });
}

function loadTrend(quiet = false, replace = false): Promise<void> {
  return trendTask.run(async current => {
    try {
      const result = await api.metrics(range.value);
      if (current()) { trend.value = result; trendError.value = ''; }
    } catch (e) {
      if (current()) {
        trendError.value = e instanceof ApiError ? e.message : t('health.trendLoadFailed');
        if (!quiet) message.error(trendError.value);
      }
    }
  }, replace);
}

async function refreshHealth() {
  if (manualRefreshing.value) return;
  manualRefreshing.value = true;
  try { await Promise.all([refresh(), loadTrend()]); }
  finally { manualRefreshing.value = false; }
}

onMounted(() => {
  void refresh();
  void loadTrend();
  healthTimer = window.setInterval(() => void refresh(true), 5000);
  // 曲线刷得比探针慢：一个点最快也要 10 秒才生成，刷再快也只是重画同一张图
  trendTimer = window.setInterval(() => void loadTrend(true), 15000);
});
onUnmounted(() => {
  healthTask.dispose(); trendTask.dispose();
  if (healthTimer) clearInterval(healthTimer);
  if (trendTimer) clearInterval(trendTimer);
});
watch(range, () => { trend.value = null; void loadTrend(false, true); });

// ── 曲线数据 ────────────────────────────────────────────

const points = computed(() => trend.value?.points ?? []);
const timestamps = computed(() => points.value.map((p) => p.t));

const hostSeries = computed<TrendSeries[]>(() => [
  { key: 'load', name: t('health.metric.cpuLoad'), color: 'var(--chart-1)',
    values: points.value.map((p) => p.host.loadPercent) },
  { key: 'mem', name: t('health.metric.memory'), color: 'var(--chart-2)',
    values: points.value.map((p) => p.host.memPercent) },
  { key: 'disk', name: t('health.metric.disk'), color: 'var(--chart-3)',
    values: points.value.map((p) => p.host.diskPercent) },
]);

function instanceSeries(id: string, field: 'cpuPercent' | 'memUsedMb' | 'latencyMs',
                        name: string, color: string): TrendSeries[] {
  return [{ key: `${id}-${field}`, name, color,
            values: points.value.map((p) => p.instances[id]?.[field] ?? null) }];
}

function statusPoints(id: string) {
  return points.value.map((p) => ({ t: p.t, verdict: p.instances[id]?.verdict ?? null }));
}

/**
 * 图里没有数据时，必须说清是哪一种「没有」——
 * 「没开采样」「刚启动还没攒够」「这个实例当时还不存在」是三件不同的事，
 * 都显示成「暂无数据」的话，运维只能靠猜。
 */
const emptyText = computed(() => {
  if (trendError.value) return t('health.trend.readFailed');
  if (!trend.value) return t('health.trend.loading');
  if (!trend.value.enabled) return t('health.trend.disabled');
  if (points.value.length === 0) return t('health.trend.accumulating');
  return t('health.trend.noSamples');
});

const sinceText = computed(() => {
  const first = trend.value?.firstSampleAt;
  if (!first) return '';
  const min = Math.floor((Date.now() - first) / 60000);
  if (min < 1) return t('health.trend.justStarted');
  if (min < 60) return t('health.trend.sinceMinutes', { min });
  return t('health.trend.sinceHours', { hours: Math.floor(min / 60), min: min % 60 });
});

// ── 状态呈现 ────────────────────────────────────────────

const verdict = (v: InstanceHealth['verdict']) =>
  v === 'healthy' ? { type: 'success' as const, text: t('common.verdict.healthy') }
  : v === 'degraded' ? { type: 'warning' as const, text: t('common.verdict.degraded') }
  : { type: 'error' as const, text: t('common.verdict.down') };

/** 把秒数说成人话 */
function duration(sec: number): string {
  const min = Math.floor(sec / 60);
  if (min < 60) return t('health.duration.minutes', { min });
  const h = Math.floor(min / 60);
  if (h < 24) return t('health.duration.hours', { hours: h, min: min % 60 });
  return t('health.duration.days', { days: Math.floor(h / 24), hours: h % 24 });
}

function currentOf(h: InstanceHealth, field: 'cpuPercent' | 'memUsedMb' | 'latencyMs'): string {
  if (field === 'cpuPercent') return h.container.cpuPercent === null ? '—' : `${h.container.cpuPercent}%`;
  if (field === 'memUsedMb') {
    return h.container.memUsedMb === null ? '—'
      : `${h.container.memUsedMb} / ${h.container.memLimitMb ?? '—'} MB`;
  }
  return h.app.ok && h.app.latencyMs !== null ? `${h.app.latencyMs} ms` : t('health.metric.unreachable');
}

/** 汇总条的占比。总数为 0 时不画，免得出现一条含义不明的空条 */
const shares = computed(() => {
  const s = summary.value;
  if (!s || s.total === 0) return [];
  return ([
    { key: 'healthy', n: s.healthy, color: 'var(--success)' },
    { key: 'degraded', n: s.degraded, color: 'var(--warning)' },
    { key: 'down', n: s.down, color: 'var(--error)' },
  ]).filter((x) => x.n > 0);
});
</script>

<template>
  <div class="page">
    <div class="bar">
      <div class="ttl">
        <h2>{{ t('health.title') }}</h2>
        <FieldHelp>
          <p>{{ t('health.help.layers') }}</p>
          <p><I18nText k="health.help.current" :params="{ interval: trend?.intervalSec || 10 }">
            <template #now><b>{{ t('health.help.now') }}</b></template>
          </I18nText></p>
          <p><I18nText k="health.help.memory">
            <template #memoryOnly><b>{{ t('health.help.memoryOnly') }}</b></template>
          </I18nText></p>
          <p class="fh-warn">{{ t('health.help.shortCurve') }}</p>
        </FieldHelp>
      </div>
      <div class="rng">
        <RefreshButton :loading="manualRefreshing" :label="t('health.refresh')" @click="refreshHealth" />
        <NRadioGroup v-model:value="range" size="small">
          <NRadioButton v-for="r in RANGES" :key="r.value" :value="r.value" :label="r.label" />
        </NRadioGroup>
        <span v-if="sinceText" class="since">{{ sinceText }}</span>
      </div>
    </div>

    <NAlert v-if="healthError" type="error" :bordered="false">{{ t(summary ? 'health.errorRetryKept' : 'health.errorRetry', { error: healthError }) }}</NAlert>
    <NAlert v-if="trendError" type="warning" :bordered="false">{{ t('health.errorRetry', { error: trendError }) }}</NAlert>

    <NSpin :show="loading">
      <div v-if="summary" class="kpis">
        <NCard class="kpi" :bordered="false">
          <span class="k">{{ t('health.kpi.total') }}</span>
          <div class="v num">{{ summary.total }}</div>
          <div v-if="shares.length" class="share">
            <i v-for="s in shares" :key="s.key" :style="{ flexGrow: s.n, background: s.color }" />
          </div>
        </NCard>
        <NCard class="kpi" :bordered="false">
          <span class="k">{{ t('common.verdict.healthy') }}</span>
          <div class="v num" style="color: var(--success)">{{ summary.healthy }}</div>
        </NCard>
        <NCard class="kpi" :bordered="false">
          <span class="k">{{ t('common.verdict.degraded') }}</span>
          <div class="v num" style="color: var(--warning)">{{ summary.degraded }}</div>
        </NCard>
        <NCard class="kpi" :bordered="false">
          <span class="k">{{ t('common.verdict.down') }}</span>
          <div class="v num" style="color: var(--error)">{{ summary.down }}</div>
        </NCard>
      </div>

      <NCard v-if="host" class="block" :bordered="false">
        <div class="ch">
          <h3>{{ t('health.host.title') }}</h3>
          <span class="hint">{{ t('health.host.summary', { cores: host.cpuCount, uptime: duration(host.uptimeSec) }) }}</span>
        </div>

        <div class="host">
          <div class="rings">
            <RingGauge :label="t('health.metric.cpuLoad')" :percent="host.loadPercent"
                       :detail="t('health.host.cores', { count: host.cpuCount })" />
            <RingGauge :label="t('health.metric.memory')" :percent="host.memPercent"
                       :detail="`${host.memUsedMb} / ${host.memTotalMb} MB`" />
            <RingGauge :label="t('health.metric.disk')" :percent="host.diskPercent"
                       :detail="host.diskTotalGb === null ? t('common.unavailable') : `${host.diskUsedGb} / ${host.diskTotalGb} GB`" />
          </div>
          <div class="chart">
            <div class="ct">
              {{ t('health.host.trend') }}
              <FieldHelp>
                <p><I18nText k="health.help.loadDefinition">
                  <template #definition><b>{{ t('health.help.loadDefinitionBold') }}</b></template>
                </I18nText></p>
                <p><I18nText k="health.help.loadOver">
                  <template #full><code>100%</code></template>
                  <template #double><code>200%</code></template>
                </I18nText></p>
                <p>{{ t('health.help.axis') }}</p>
              </FieldHelp>
            </div>
            <TrendChart :timestamps="timestamps" :series="hostSeries" unit="%"
                        :height="212" :empty-text="emptyText" />
          </div>
        </div>

        <NAlert v-if="!host.memReliable" type="info" :bordered="false" style="margin-top:14px">
          <I18nText k="health.host.memUnreliable">
            <template #field><code class="hint-code mono">MemAvailable</code></template>
          </I18nText>
        </NAlert>
      </NCard>

      <NEmpty v-if="summary && !loading && !healthError && list.length === 0" :description="t('health.empty.noInstances')" style="padding: 40px 0">
        <template #extra>
          <NButton size="small" type="primary" @click="router.push({ name: 'instances' })">
            {{ t('health.empty.createFirst') }}
          </NButton>
        </template>
      </NEmpty>

      <template v-else-if="list.length > 0">
        <div class="sect">
          <h3>{{ t('health.instances.title') }}</h3>
          <span class="lgd">
            <i style="background: var(--success)" />{{ t('common.verdict.healthy') }}
            <i style="background: var(--warning)" />{{ t('common.verdict.degraded') }}
            <i style="background: var(--error)" />{{ t('common.verdict.down') }}
            <i style="background: var(--border)" />{{ t('common.chart.noData') }}
          </span>
        </div>

        <div class="grid">
          <NCard v-for="h in list" :key="h.id" class="item" :bordered="false">
            <div class="head">
              <span class="id mono">{{ h.id }}</span>
              <NTag :type="verdict(h.verdict).type" size="small" round>{{ verdict(h.verdict).text }}</NTag>
            </div>

            <div class="stat">
              <div class="sr">
                <span class="lb">{{ t('health.instances.strip', { range: RANGES.find((r) => r.value === range)?.label ?? '' }) }}</span>
                <span class="hint">{{ instanceUptimeLabel(h) }}</span>
              </div>
              <StatusStrip :points="statusPoints(h.id)" />
            </div>

            <div class="metrics">
              <div class="m">
                <div class="mr"><span class="lb">CPU</span><b class="num">{{ currentOf(h, 'cpuPercent') }}</b></div>
                <TrendChart :timestamps="timestamps"
                            :series="instanceSeries(h.id, 'cpuPercent', 'CPU', 'var(--chart-1)')"
                            unit="%" :height="46" compact :empty-text="t('health.trend.noHistory')" />
              </div>
              <div class="m">
                <div class="mr"><span class="lb">{{ t('health.metric.memory') }}</span><b class="num">{{ currentOf(h, 'memUsedMb') }}</b></div>
                <TrendChart :timestamps="timestamps"
                            :series="instanceSeries(h.id, 'memUsedMb', t('health.metric.memory'), 'var(--chart-2)')"
                            unit="MB" :height="46" compact :empty-text="t('health.trend.noHistory')" />
              </div>
              <div class="m">
                <div class="mr">
                  <span class="lb">{{ t('health.metric.probeLatency') }}
                    <FieldHelp>
                      <p><I18nText k="health.help.latency">
                        <template #gist><b>{{ t('health.help.latencyGist') }}</b></template>
                      </I18nText></p>
                      <p><I18nText k="health.help.latencyGap">
                        <template #gap><b>{{ t('health.help.latencyGapBold') }}</b></template>
                      </I18nText></p>
                    </FieldHelp>
                  </span>
                  <b class="num" :class="{ bad: !h.app.ok }">{{ currentOf(h, 'latencyMs') }}</b>
                </div>
                <TrendChart :timestamps="timestamps"
                            :series="instanceSeries(h.id, 'latencyMs', t('health.metric.latency'), 'var(--chart-4)')"
                            unit="ms" :height="46" compact :empty-text="t('health.trend.noHistory')" />
              </div>
            </div>

            <div class="layers">
              <div class="layer">
                <div class="lname">{{ t('health.layer.container') }}</div>
                <div class="r"><span class="lb">{{ t('common.status') }}</span>
                  <span>{{ h.container.state }}<span v-if="h.container.restartCount" class="warn">
                    · {{ t('health.layer.restarts', { count: h.container.restartCount }) }}</span></span></div>
              </div>
              <div class="layer">
                <div class="lname">{{ t('health.layer.app') }}</div>
                <div class="r"><span class="lb">{{ t('health.layer.httpProbe') }}</span>
                  <span v-if="h.app.ok" class="ok num">{{ h.app.status }} · {{ h.app.latencyMs }}ms</span>
                  <span v-else class="bad">{{ serverText(h.app.error) ?? t('health.metric.unreachable') }}</span></div>
              </div>
              <div class="layer">
                <div class="lname">{{ t('health.layer.business') }}</div>
                <div class="r"><span class="lb">{{ t('health.layer.flow') }}</span>
                  <span :class="h.flow.started ? 'ok' : 'bad'">{{ h.flow.started ? t('health.layer.started') : t('health.layer.notStarted') }}</span></div>
                <div class="r"><span class="lb">{{ t('health.layer.recentErrors') }}</span>
                  <span :class="h.flow.recentErrors ? 'bad num' : 'num'">{{ h.flow.recentErrors }}</span></div>
                <div v-if="h.acquisition" class="r"><span class="lb">{{ t('health.layer.devices') }}</span>
                  <span :class="h.acquisition.failing ? 'bad num' : 'num'">{{ acquisitionLabel(h.acquisition) }}</span></div>
              </div>
            </div>

            <div v-if="h.acquisition?.failing" class="err">
              {{ failingDevicesLabel(h.acquisition) }}
              <NButton v-if="can('field:view')" text size="tiny" type="primary"
                       @click="router.push({ name: 'field', query: { instance: h.id } })">{{ t('health.layer.viewDevices') }}</NButton>
            </div>

            <div v-if="h.flow.lastError" class="err mono">{{ serverText(h.flow.lastError) }}</div>
          </NCard>
        </div>
      </template>
    </NSpin>
  </div>
</template>

<style scoped>
.page { display: flex; flex-direction: column; gap: 18px; }
.bar { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
.bar h2 { margin: 0; font-size: var(--fs-xl); font-weight: 600; }
.bar .ttl { display: flex; align-items: center; gap: 6px; }
.rng { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.since { font-size: var(--fs-xs); color: var(--muted); }

.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 16px; margin-bottom: 18px; }
.kpi { border-radius: var(--r); box-shadow: var(--shadow); }
.kpi .k { font-size: var(--fs-sm); color: var(--muted); }
.kpi .v { font-size: var(--fs-2xl); font-weight: 600; line-height: 1.25; }
.share { display: flex; gap: 2px; height: 4px; margin-top: 6px; border-radius: 3px; overflow: hidden; }
.share i { flex-basis: 0; }

.block { border-radius: var(--r); box-shadow: var(--shadow); margin-bottom: 18px; }
.ch { display: flex; align-items: baseline; gap: 10px; margin-bottom: 14px; }
.ch h3, .sect h3 { margin: 0; font-size: var(--fs-lg); font-weight: 600; }
.hint { font-size: var(--fs-xs); color: var(--muted); }
.host { display: grid; grid-template-columns: auto 1fr; gap: 26px; align-items: center; }
.rings { display: flex; gap: 18px; flex-wrap: wrap; justify-content: center; }
.chart { min-width: 0; }
.ct { font-size: var(--fs-sm); color: var(--text-2); margin-bottom: 2px; }

.sect { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: -4px; }
.lgd { display: inline-flex; align-items: center; gap: 5px; font-size: var(--fs-xs); color: var(--muted); }
.lgd i { width: 8px; height: 8px; border-radius: 2px; display: inline-block; margin-left: 7px; }

.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 16px; }
.item { border-radius: var(--r); box-shadow: var(--shadow); }
.head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
.id { font-weight: 600; }

.stat { margin-bottom: 14px; }
.sr { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; margin-bottom: 5px; }
.metrics { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; margin-bottom: 14px; }
.m { min-width: 0; }
.mr { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; font-size: var(--fs-xs); }
.mr b { font-weight: 600; font-size: var(--fs-sm); }
.mr b.bad { color: var(--error); }

.layers { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 12px;
          border-top: 1px solid var(--border); padding-top: 11px; }
.lname { font-size: var(--fs-xs); text-transform: uppercase; color: var(--muted); margin-bottom: 5px; }
.r { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: var(--fs-sm); padding: 1px 0; }
.lb { color: var(--muted); white-space: nowrap; }
.ok { color: var(--success); } .bad { color: var(--error); } .warn { color: var(--warning); }
.err { margin-top: 10px; font-size: var(--fs-xs); color: var(--error); word-break: break-all; line-height: 1.5; }
/* 元素选择器一律加类名限定：裸 code{} 会顺着插槽跑进 tooltip 的传送门，见 12 号文 5.1 */
.hint-code { background: var(--grey100); padding: 1px 5px; border-radius: 4px; }

@media (max-width: 900px) {
  .host { grid-template-columns: 1fr; gap: 16px; }
  .grid { grid-template-columns: 1fr; }
}
@media (max-width: 560px) {
  .metrics { grid-template-columns: 1fr; }
}
</style>
