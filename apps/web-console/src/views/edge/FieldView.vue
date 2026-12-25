<script setup lang="ts">
/**
 * 现场设备（T4.5）。
 *
 * 这一页有**两块来源完全不同**的内容，它们在界面上必须始终分开：
 *
 *   · **已纳管**：实例里的 `@thinglinks` 节点主动回报的台账，有在线状态、
 *     点位当前值与质量码 —— 这是可信的。
 *   · **未纳管**：从那台实例的 flows.json 反推出来的尽力探测，没有运行时数据、
 *     可能漏、可能认错 —— 这只是「看起来还接了这些东西」。
 *
 * 两边的数字**绝不相加**，也不放进同一张表。06 号文把这条定为诚信问题：
 * 让用户以为看到的是全厂全部设备，比让他知道「平台只看得见一部分」更糟 ——
 * 他会据此判断现场是不是都正常。
 */
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { NSelect, NSpin, NEmpty, NTag, NButton, NAlert, NPagination, useMessage } from 'naive-ui';
import { useRoute, useRouter } from 'vue-router';
import { api, ApiError } from '../../api/client';
import TrendChart from '../../components/TrendChart.vue';
import FieldValue from './components/FieldValue.vue';
import { fieldDeviceFailure, fieldDeviceStatus } from './field-status';
import { createFieldRefreshTask } from './field-refresh';
import { formatFieldValue } from './field-value';
import { fieldTagKey, fieldServiceLabel, fieldTagPage, fieldServiceOptions } from './field-tags';
import type { TagHistory } from '../../api/types';
import type {
  Instance, FieldDeviceRecord, FieldTagRecord, FieldSummary, ProbeResult,
} from '../../api/types';
import FieldHelp from '../../components/FieldHelp.vue';
import RefreshButton from '../../components/RefreshButton.vue';
import AcquisitionDialog from '../flows/components/AcquisitionDialog.vue';
import { can, canOperate } from '../../api/permissions';
import { formatTime, t, serverText } from '../../i18n/index.ts';
import I18nText from '../../i18n/I18nText.ts';

const router = useRouter();
const route = useRoute();
const message = useMessage();
const acquisitionDialog = ref<InstanceType<typeof AcquisitionDialog>>();

const loading = ref(true);
const manualRefreshing = ref(false);
const refreshError = ref('');
const instanceRefreshError = ref('');
const instances = ref<Instance[]>([]);
/** 空串 = 跨实例聚合。后端按登录者的授权逐条过滤，这里拿到多少就是他能看多少 */
const scope = ref(typeof route.query['instance'] === 'string' ? route.query['instance'] : '');
const summary = ref<FieldSummary | null>(null);
const devices = ref<FieldDeviceRecord[]>([]);
const instancesById = computed(() => new Map(instances.value.map((instance) => [instance.id, instance])));
const deviceStatus = (device: FieldDeviceRecord) =>
  fieldDeviceStatus(device, instancesById.value.get(device.instanceId));
/** 没有或一条；用数组是为了在模板里 v-for 取到非空值 */
const deviceFailures = (device: FieldDeviceRecord) => {
  const failure = fieldDeviceFailure(device, deviceStatus(device));
  return failure ? [failure] : [];
};
/** 离线但没有原因：旧流程不上报，或者采集根本没有在运行 */
const failureMissing = (device: FieldDeviceRecord) =>
  device.presenceState === 'offline' && !device.failure && !deviceStatus(device).instanceUnavailable;
const openDiagnosis = (device: FieldDeviceRecord) => router.push({ name: 'diag', query: { instance: device.instanceId } });
const managedOnline = computed(() => devices.value.filter((device) => deviceStatus(device).online).length);

const scopeOptions = computed(() => [
  { label: t('field.scope.all'), value: '' },
  ...instances.value.map((i) => ({ label: t('field.scope.instance', { name: i.name, id: i.id }), value: i.id })),
]);

// ── 已纳管台账 ──────────────────────────────────────────

const keyOf = (d: { instanceId: string; nodeId: string }) => `${d.instanceId}/${d.nodeId}`;

/*
 * 点位按设备懒加载，不在列表阶段全量拉：
 * 现场一台实例几千个点，全拉进来首屏要等，而用户一次只看一台设备。
 */
const expanded = ref<Set<string>>(new Set());
const tagsOf = ref<Map<string, FieldTagRecord[]>>(new Map());
const tagsBusy = ref<Set<string>>(new Set());
const tagErrors = ref<Map<string, string>>(new Map());
const tagRequests = new Map<string, Promise<void>>();
let tagGeneration = 0;

const serviceScopes = ref<Map<string, string>>(new Map());
const tagPages = ref<Map<string, number>>(new Map());
const visibleTags = computed(() => new Map([...tagsOf.value].map(([key, tags]) =>
  [key, fieldTagPage(tags, serviceScopes.value.get(key) ?? '*', tagPages.value.get(key) ?? 1)])));
const tagPage = (device: FieldDeviceRecord) => visibleTags.value.get(keyOf(device)) ?? fieldTagPage([], '*', 1);
function selectService(device: FieldDeviceRecord, serviceCode: string) {
  serviceScopes.value = new Map(serviceScopes.value).set(keyOf(device), serviceCode);
  tagPages.value = new Map(tagPages.value).set(keyOf(device), 1);
  closeTrend();
}
function selectTagPage(device: FieldDeviceRecord, page: number) {
  tagPages.value = new Map(tagPages.value).set(keyOf(device), page);
  closeTrend();
}

function loadTags(d: FieldDeviceRecord, quiet = false): Promise<void> {
  const k = keyOf(d);
  const active = tagRequests.get(k);
  if (active) return active;
  const generation = tagGeneration;
  tagsBusy.value = new Set(tagsBusy.value).add(k);
  const request = (async () => {
    try {
      const r = await api.fieldTags(d.instanceId, d.nodeId);
      if (generation !== tagGeneration) return;
      tagsOf.value = new Map(tagsOf.value).set(k, r.tags);
      const errors = new Map(tagErrors.value); errors.delete(k); tagErrors.value = errors;
    } catch (e) {
      if (generation !== tagGeneration) return;
      const error = e instanceof ApiError ? e.message : t('field.device.tagsFailed');
      tagErrors.value = new Map(tagErrors.value).set(k, error);
      if (!quiet) message.error(error);
    }
  })().finally(() => {
    if (tagRequests.get(k) === request) tagRequests.delete(k);
    if (generation === tagGeneration) {
      const busy = new Set(tagsBusy.value); busy.delete(k); tagsBusy.value = busy;
    }
  });
  tagRequests.set(k, request);
  return request;
}

async function toggle(d: FieldDeviceRecord) {
  const k = keyOf(d);
  const next = new Set(expanded.value);
  if (next.has(k)) {
    next.delete(k);
    expanded.value = next;
    return;
  }
  next.add(k);
  expanded.value = next;
  await loadTags(d);
}

const instanceRefresh = createFieldRefreshTask();
const deviceRefresh = createFieldRefreshTask();
function loadInstances(): Promise<void> {
  return instanceRefresh.run(async (current) => {
    try {
      const r = await api.instances();
      if (current()) { instances.value = r.instances; instanceRefreshError.value = ''; }
    } catch { if (current()) instanceRefreshError.value = t('field.instancesFailed'); }
  });
}
function load(quiet = false, replace = false): Promise<void> {
  // 两路读取互不阻塞；慢请求由后续轮询复用，失败时保留最近确认的实例状态。
  void loadInstances();
  return deviceRefresh.run(async (current) => {
    try {
      const id = scope.value || undefined;
      const [s, d] = await Promise.all([api.fieldSummary(id), api.fieldDevices(id)]);
      if (!current()) return;
      summary.value = s;
      devices.value = d.devices;
      refreshError.value = '';

      // 展开着的设备跟着一起刷 —— 点位当前值本来就是这一页要盯的东西
      const alive = new Set(d.devices.map(keyOf));
      for (const k of manualRefreshing.value ? [] : expanded.value) {
        if (!alive.has(k)) continue;
        const dev = d.devices.find((x) => keyOf(x) === k);
        // 点位请求有自己的 busy 守卫；慢点位不占用台账刷新任务。
        if (dev) void loadTags(dev, true);
      }
    } catch (e) {
      if (current()) {
        refreshError.value = e instanceof ApiError ? e.message : t('field.refreshFailed');
        if (!quiet) message.error(refreshError.value);
      }
    } finally {
      if (current()) loading.value = false;
    }
  }, replace);
}

async function refreshField() {
  if (manualRefreshing.value) return;
  const generation = tagGeneration;
  manualRefreshing.value = true;
  try {
    const instanceRequest = loadInstances();
    await load();
    if (generation !== tagGeneration) return;
    await Promise.all([instanceRequest, ...devices.value.filter(d => expanded.value.has(keyOf(d))).map(d => loadTags(d))]);
    if (generation !== tagGeneration) return;
    const selected = [...tagsOf.value.values()].flat().find(tag => fieldTagKey(tag) === openTag.value);
    if (selected) await toggleTrend(selected, true);
  } finally { manualRefreshing.value = false; }
}

async function onScopeChange(v: string) {
  scope.value = v;
  // 换了范围，上一台实例的探测结果与展开状态都不再适用
  probe.value = null;
  probeNote.value = '';
  expanded.value = new Set();
  tagGeneration++; tagRequests.clear(); tagsBusy.value = new Set(); tagErrors.value = new Map();
  tagsOf.value = new Map();
  serviceScopes.value = new Map(); tagPages.value = new Map(); closeTrend();
  loading.value = true;
  await load(false, true);
}

let timer: number | undefined;
onMounted(() => {
  void load();
  timer = window.setInterval(() => void load(true), 10_000);
});
onBeforeUnmount(() => {
  tagGeneration++; tagRequests.clear();
  instanceRefresh.dispose();
  deviceRefresh.dispose();
  if (timer !== undefined) window.clearInterval(timer);
});

// ── 未纳管：南向探测 ─────────────────────────────────────

const probe = ref<ProbeResult | null>(null);
const probeNote = ref('');
const probing = ref(false);

/*
 * 探测不自动跑，要用户点。
 * 它读的是实例的 flows.json（可能几 MB），且结果对现场没有实时意义 ——
 * 用轮询定期解析纯属浪费，用户想看时点一下就够。
 */
async function runProbe() {
  if (!scope.value) return;
  probing.value = true;
  probeNote.value = '';
  try {
    const r = await api.southbound(scope.value);
    probe.value = r;
    if (r.reason) probeNote.value = serverText(r.reason);
  } catch (e) {
    probe.value = null;
    probeNote.value = e instanceof ApiError ? e.message : t('field.probe.failed');
  } finally {
    probing.value = false;
  }
}

/** 探测出的点位按设备归组；归不上的（认不出 owner）单独一组 */
const probedTagsOf = computed(() => {
  const m = new Map<string, number>();
  for (const tag of probe.value?.tags ?? []) m.set(tag.nodeId, (m.get(tag.nodeId) ?? 0) + 1);
  return m;
});
const orphanTags = computed(() => (probe.value?.tags ?? []).filter((tag) => tag.nodeId === ''));

// ── 点位趋势 ────────────────────────────────────────────
/*
 * **点开哪个点位才查哪个**，不是展开设备就把所有点位的历史一起拉。
 * 一台设备几十个点位很常见，那样一次就是几十个查询打在正在跑采集的盒子上 ——
 * 而现场看趋势时，一次只关心一个点位。
 */
const openTag = ref('');
const hist = ref<TagHistory | null>(null);
const histBusy = ref(false);
let historyGeneration = 0;
function closeTrend() { historyGeneration++; openTag.value = ''; hist.value = null; histBusy.value = false; }

async function toggleTrend(tag: FieldTagRecord, force = false): Promise<void> {
  const k = fieldTagKey(tag);
  if (openTag.value === k && !force) { closeTrend(); return; }
  const generation = ++historyGeneration;
  openTag.value = k;
  hist.value = null;
  histBusy.value = true;
  try {
    const response = await api.tagHistory(tag.instanceId, tag.nodeId, tag.tagId, 300, tag.serviceCode || '');
    if ((response.serviceCode ?? '') !== (tag.serviceCode || '')) throw new ApiError(409, t('field.trend.mismatch'));
    if (generation === historyGeneration) hist.value = response;
  } catch (e) {
    if (generation === historyGeneration) { message.error(e instanceof ApiError ? e.message : t('field.trend.failed')); openTag.value = ''; }
  } finally {
    if (generation === historyGeneration) histBusy.value = false;
  }
}

/** 趋势读数和列表里的当前值写法一致，保留原来的小数 */
const formatTrendValue = (value: number) => formatFieldValue(value).display;

/** TrendChart 要的是等长的时间戳与数值数组；非数值点位画不出趋势，一律给 null 断线 */
const trendData = computed(() => {
  const pts = hist.value?.points ?? [];
  return {
    timestamps: pts.map((p) => Date.parse(p.at)),
    series: [{
      key: 'v', name: t('field.trend.series'), color: 'var(--chart-1)',
      values: pts.map((p) => (typeof p.value === 'number' ? p.value : null)),
    }],
  };
});

// ── 展示 ────────────────────────────────────────────────

/** 相对时间。绝对时刻放 title 里，排障时要对日志还是得看准点 */
function fmtAgo(iso: string | null): string {
  if (!iso) return t('field.time.never');
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  const sec = Math.round((Date.now() - at) / 1000);
  if (sec < 0) return t('field.time.justNow');
  if (sec < 60) return t('field.time.seconds', { n: sec });
  if (sec < 3600) return t('field.time.minutes', { n: Math.floor(sec / 60) });
  if (sec < 86400) return t('field.time.hours', { n: Math.floor(sec / 3600) });
  return t('field.time.days', { n: Math.floor(sec / 86400) });
}

function fmtAbs(iso: string | null): string {
  if (!iso) return t('field.time.neverReported');
  return formatTime(iso);
}

/** 质量码只分「好」与「不好」两档展示：现场关心的是这个数能不能信 */
function qualityBad(q: string): boolean {
  return q !== '' && q.toLowerCase() !== 'good';
}
</script>

<template>
  <div class="page">
    <div class="bar">
      <h2>{{ t('field.title') }}</h2>
      <div class="tools">
        <NSelect :value="scope" :options="scopeOptions" size="small" class="scope" :aria-label="t('field.scope.aria')"
                 :consistent-menu-width="false" @update:value="onScopeChange" />
        <RefreshButton :loading="manualRefreshing" :label="t('field.refresh')" @click="refreshField" />
      </div>
    </div>

    <NAlert v-if="refreshError" type="error" :bordered="false">{{ t('field.refreshFailedRetry', { error: refreshError }) }}</NAlert>
    <NAlert v-if="instanceRefreshError" type="warning" :bordered="false">{{ instanceRefreshError }}</NAlert>

    <NSpin :show="loading">
      <!-- ── 已纳管 ── -->
      <div class="card">
        <div class="ch">
          <h3>{{ t('field.managed.title') }}</h3>
          <span class="hint">
            {{ t('field.managed.hint') }}
            <FieldHelp>
              <I18nText k="field.managed.help1" tag="p">
                <template #device><code>tl-device</code></template>
                <template #tag><code>tl-tag</code></template>
                <template #uplink><code>tl-uplink</code></template>
                <template #self><b>{{ t('field.managed.help1Self') }}</b></template>
              </I18nText>
              <I18nText k="field.managed.help2" tag="p">
                <template #modbus><code>modbus</code></template>
                <template #opcua><code>opcua</code></template>
                <template #s7><code>s7</code></template>
                <template #notHere><b>{{ t('field.managed.help2NotHere') }}</b></template>
              </I18nText>
              <I18nText k="field.managed.help3" tag="p">
                <template #noSum><b>{{ t('field.managed.help3NoSum') }}</b></template>
              </I18nText>
            </FieldHelp>
          </span>
          <div v-if="summary" class="nums">
            <I18nText k="field.managed.devices" tag="span">
              <template #count><b class="num">{{ summary.managed.devices }}</b></template>
            </I18nText>
            <I18nText k="field.managed.online" tag="span">
              <template #count><b class="num" :class="{ warn: managedOnline < summary.managed.devices }">{{ managedOnline }}</b></template>
            </I18nText>
            <I18nText k="field.managed.tags" tag="span">
              <template #count><b class="num">{{ summary.managed.tags }}</b></template>
            </I18nText>
          </div>
        </div>

        <NEmpty v-if="summary && devices.length === 0 && !loading && !refreshError"
                :description="t('field.managed.empty')" style="padding: 30px 0">
          <template #extra>
            <I18nText k="field.managed.emptyTip" tag="p" class="empty-tip">
              <template #device><code>tl-device</code></template>
              <template #tag><code>tl-tag</code></template>
            </I18nText>
            <NButton size="small" @click="router.push({ name: 'instances' })">{{ t('field.managed.goInstances') }}</NButton>
          </template>
        </NEmpty>

        <div v-else class="list">
          <div v-for="d in devices" :key="keyOf(d)" class="dev">
            <button type="button" class="head" :aria-expanded="expanded.has(keyOf(d))"
                    :aria-label="t(expanded.has(keyOf(d)) ? 'field.device.collapseAria' : 'field.device.expandAria', { name: d.name })" @click="toggle(d)">
              <span class="caret" :class="{ open: expanded.has(keyOf(d)) }">›</span>
              <span class="dot" :class="{ on: deviceStatus(d).online }"
                    :title="deviceStatus(d).label" :aria-label="deviceStatus(d).label"></span>
              <span class="nm">{{ d.name }}</span>
              <NTag v-if="deviceStatus(d).instanceUnavailable" size="tiny">
                {{ deviceStatus(d).label }}
              </NTag>
              <NTag v-for="f in deviceFailures(d)" :key="f.label" size="tiny" :type="f.severity" :bordered="false">{{ f.label }}</NTag>
              <span class="mono id">{{ d.nodeId }}</span>
              <NTag v-if="d.protocol" size="tiny" round>{{ d.protocol }}</NTag>
              <span v-if="d.address" class="mono addr">{{ d.address }}</span>
              <span v-if="!scope" class="mono inst" :title="t('field.device.instance')">{{ d.instanceId }}</span>
              <span class="seen" :title="fmtAbs(d.lastSeen)">{{ fmtAgo(d.lastSeen) }}</span>
            </button>

            <div v-if="expanded.has(keyOf(d))" class="tags">
              <NButton v-if="canOperate(d.instanceId)" size="small" type="primary" secondary style="margin-bottom:12px"
                :disabled="deviceStatus(d).instanceUnavailable" @click="acquisitionDialog?.open(d.instanceId, d.nodeId)">{{ t('field.device.editAcquisition') }}</NButton>
              <NAlert v-for="f in deviceFailures(d)" :key="f.label" :type="f.severity" :bordered="false" :title="f.label" class="failure">
                <p>{{ f.advice }}</p>
                <p class="failure-meta">{{ t('field.failure.last', { time: fmtAbs(f.lastAt) }) }}</p>
                <p class="failure-meta">{{ t('field.failure.original') }} <code class="mono">{{ serverText(f.message) }}</code></p>
                <NButton v-if="can('diag:run')" size="tiny" @click="openDiagnosis(d)">{{ t('field.failure.diagnose') }}</NButton>
              </NAlert>
              <NAlert v-if="failureMissing(d)" type="default" :bordered="false" class="failure">
                <p>{{ t('field.failure.missing') }}</p>
                <NButton v-if="can('diag:run')" size="tiny" @click="openDiagnosis(d)">{{ t('field.failure.diagnose') }}</NButton>
              </NAlert>
              <NAlert v-if="tagErrors.get(keyOf(d))" type="error" :bordered="false">{{ t('field.device.tagErrorKept', { error: tagErrors.get(keyOf(d)) ?? '' }) }}</NAlert>
              <NAlert v-if="deviceStatus(d).instanceUnavailable" type="default" :bordered="false" class="last-values-note">
                {{ t('field.device.lastValuesNote', { status: deviceStatus(d).label }) }}
              </NAlert>
              <NSpin :show="tagsBusy.has(keyOf(d)) && !tagsOf.has(keyOf(d))" size="small">
                <NEmpty v-if="tagsOf.has(keyOf(d)) && (tagsOf.get(keyOf(d)) ?? []).length === 0 && !tagsBusy.has(keyOf(d)) && !tagErrors.has(keyOf(d))"
                        :description="t('field.device.noTags')" size="small" style="padding: 16px 0" />
                <div v-else class="service-selector">
                  <NSelect :value="serviceScopes.get(keyOf(d)) ?? '*'" :options="fieldServiceOptions(tagsOf.get(keyOf(d)) ?? [])"
                    size="small" :aria-label="t('field.device.serviceAria', { name: d.name })" @update:value="selectService(d, $event)" />
                </div>
                <table v-if="tagPage(d).total">
                  <thead>
                    <tr><th>{{ t('field.table.point') }}</th><th class="point-id">{{ t('field.table.id') }}</th><th class="r">{{ t(deviceStatus(d).instanceUnavailable ? 'field.table.last' : 'field.table.current') }}</th><th class="point-quality">{{ t('field.table.quality') }}</th><th class="point-updated">{{ t('field.table.updated') }}</th><th class="r trend-action">{{ t('common.actions') }}</th></tr>
                  </thead>
                  <tbody>
                    <template v-for="({ value: tag }, position) in tagPage(d).items" :key="fieldTagKey(tag)">
                    <tr v-if="position === 0 || tagPage(d).items[position - 1]?.value.serviceCode !== tag.serviceCode" class="service-group">
                      <td colspan="6">{{ fieldServiceLabel(tag.serviceCode || '') }}</td>
                    </tr>
                    <tr>
                      <td class="point-name">{{ tag.name || tag.tagId }}
                        <span v-if="tag.name && tag.name !== tag.tagId" class="compact-meta mono">{{ tag.tagId }}</span>
                        <span class="compact-meta" :class="{ 'quality-warning': qualityBad(tag.quality) }">{{ tag.quality || 'good' }} · {{ fmtAgo(tag.lastAt) }}</span>
                      </td>
                      <td class="mono muted point-id">{{ tag.tagId }}</td>
                      <td class="r">
                        <FieldValue :value="tag.lastValue" />
                        <span v-if="tag.unit" class="unit">{{ tag.unit }}</span>
                      </td>
                      <td class="point-quality">
                        <NTag v-if="qualityBad(tag.quality)" size="tiny" type="warning">
                          {{ tag.quality }}
                        </NTag>
                        <span v-else class="muted">good</span>
                      </td>
                      <td class="muted point-updated" :title="fmtAbs(tag.lastAt)">{{ fmtAgo(tag.lastAt) }}</td>
                      <td class="r trend-action">
                        <NButton size="small" type="primary" class="trend-button"
                                 :ghost="openTag !== fieldTagKey(tag)"
                                 :class="{ 'is-open': openTag === fieldTagKey(tag) }"
                                 :aria-expanded="openTag === fieldTagKey(tag)"
                                 :aria-label="t(openTag === fieldTagKey(tag) ? 'field.table.hideTrendAria' : 'field.table.showTrendAria', { service: fieldServiceLabel(tag.serviceCode || ''), tag: tag.tagId })"
                                 @click="toggleTrend(tag)">
                          <template #icon>
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                                 stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                              <path v-if="openTag === fieldTagKey(tag)" d="m6 15 6-6 6 6" />
                              <path v-else d="M4 4v16h16M7 14l4-4 4 3 5-7" />
                            </svg>
                          </template>
                          {{ t(openTag === fieldTagKey(tag) ? 'field.table.hideTrend' : 'field.table.showTrend') }}
                        </NButton>
                      </td>
                    </tr>
                    <tr v-if="openTag === fieldTagKey(tag)" class="trend">
                      <td colspan="6">
                        <div class="trend-content">
                        <NSpin :show="histBusy" size="small">
                          <!-- 未启用要说清是配置关掉的，不是采集坏了 -->
                          <NAlert v-if="hist && !hist.enabled" type="default" :bordered="false">
                            {{ serverText(hist.reason) ?? t('field.trend.disabled') }}
                          </NAlert>
                          <template v-else-if="hist">
                            <TrendChart :timestamps="trendData.timestamps" :series="trendData.series"
                                        :unit="tag.unit" :height="150" :format-value="formatTrendValue"
                                        :empty-text="t('field.trend.empty')" />
                            <p class="hint">
                              {{ t('field.trend.samples', { count: hist.points.length }) }}
                              <template v-if="hist.oldest">
                                <I18nText k="field.trend.oldest" :params="{ time: fmtAbs(hist.oldest), rows: hist.rows, maxRows: hist.maxRows }">
                                  <template #byRows><b>{{ t('field.trend.byRows') }}</b></template>
                                </I18nText>
                              </template>
                              {{ t('field.trend.sparse') }}
                            </p>
                          </template>
                        </NSpin>
                        </div>
                      </td>
                    </tr>
                    </template>
                  </tbody>
                </table>
                <div v-if="tagPage(d).total" class="tag-pagination">
                  <span class="hint">{{ t('field.table.range', { from: tagPage(d).start + 1, to: tagPage(d).end, total: tagPage(d).total }) }}</span>
                  <NPagination v-if="tagPage(d).pageCount > 1" :page="tagPage(d).page" :page-count="tagPage(d).pageCount" :page-slot="5"
                    size="small" :aria-label="t('field.table.paginationAria', { name: d.name })" @update:page="selectTagPage(d, $event)" />
                </div>
              </NSpin>
            </div>
          </div>
        </div>
      </div>

      <!-- ── 未纳管 ── -->
      <div class="card probe">
        <div class="ch">
          <h3>{{ t('field.probe.title') }}</h3>
          <span class="hint">
            {{ t('field.probe.hint') }}
            <FieldHelp>
              <I18nText k="field.probe.help1" tag="p">
                <template #file><code>flows.json</code></template>
                <template #modbus><code>modbus</code></template>
                <template #opcua><code>opcua</code></template>
                <template #s7><code>s7</code></template>
                <template #best><b>{{ t('field.probe.help1Best') }}</b></template>
              </I18nText>
              <I18nText k="field.probe.help2" tag="p">
                <template #noRuntime><b>{{ t('field.probe.help2NoRuntime') }}</b></template>
              </I18nText>
              <I18nText k="field.probe.help3" tag="p">
                <template #mayMiss><b>{{ t('field.probe.help3MayMiss') }}</b></template>
              </I18nText>
            </FieldHelp>
          </span>
          <div class="acts">
            <NButton size="tiny" :loading="probing" :disabled="!scope" @click="runProbe">
              {{ t(probe ? 'field.probe.rerun' : 'field.probe.run') }}
            </NButton>
          </div>
        </div>

        <NAlert v-if="!scope" type="default" :bordered="false" size="small">
          {{ t('field.probe.needScope') }}
        </NAlert>

        <template v-else>
          <NAlert v-if="probeNote" type="warning" :bordered="false" size="small"
                  style="margin-bottom: 12px">
            {{ probeNote }}
          </NAlert>

          <p v-if="!probe && !probing && !probeNote" class="idle">
            {{ t('field.probe.idle') }}
          </p>

          <template v-if="probe">
            <NEmpty v-if="probe.devices.length === 0 && probe.unrecognized.length === 0"
                    :description="t('field.probe.none')" size="small" style="padding: 22px 0" />

            <div v-if="probe.devices.length > 0" class="ptable">
              <table>
                <thead>
                  <tr><th>{{ t('field.probe.device') }}</th><th>{{ t('field.probe.protocol') }}</th><th>{{ t('field.probe.address') }}</th><th>{{ t('field.probe.points') }}</th><th>{{ t('field.probe.nodeType') }}</th></tr>
                </thead>
                <tbody>
                  <tr v-for="d in probe.devices" :key="d.nodeId">
                    <td>
                      {{ d.name || d.nodeId }}
                      <NTag size="tiny" round type="warning" class="unmanaged">{{ t('field.probe.unmanaged') }}</NTag>
                    </td>
                    <td class="mono">{{ d.protocol }}</td>
                    <td class="mono muted">{{ d.address }}</td>
                    <td class="num">{{ probedTagsOf.get(d.nodeId) ?? 0 }}</td>
                    <td class="mono muted">{{ d.sourceType }}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            <I18nText v-if="orphanTags.length > 0" k="field.probe.orphans" tag="p" class="note">
              <template #count><b class="num">{{ orphanTags.length }}</b></template>
            </I18nText>

            <div v-if="probe.unrecognized.length > 0" class="unknown">
              <I18nText k="field.probe.unrecognized" tag="p" class="note">
                <template #bold><b>{{ t('field.probe.unrecognizedBold') }}</b></template>
              </I18nText>
              <div class="chips">
                <NTag v-for="u in probe.unrecognized" :key="u.type" size="small" round>
                  <span class="mono">{{ u.type }}</span>
                  <span class="cnt">×{{ u.count }}</span>
                </NTag>
              </div>
            </div>
          </template>
        </template>
      </div>
    </NSpin>
    <AcquisitionDialog ref="acquisitionDialog" @updated="refreshField" />
  </div>
</template>

<style scoped>
.page { display: flex; flex-direction: column; gap: 18px; }
.bar { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
.bar h2 { margin: 0; font-size: var(--fs-xl); font-weight: 600; }
.tools { display: flex; align-items: center; gap: 8px; }
.scope { width: 220px; }

.card {
  background: var(--surface); border-radius: var(--r); box-shadow: var(--shadow);
  padding: 18px 20px; margin-bottom: 2px;
}
/* 未纳管那块整体压一档，视觉上就不会被读成和上面同级的台账 */
.card.probe { margin-top: 18px; background: var(--sidebar); }
.ch { display: flex; align-items: baseline; gap: 10px; margin-bottom: 12px; flex-wrap: wrap; }
.ch h3 { margin: 0; font-size: var(--fs-lg); font-weight: 600; }
.hint { font-size: var(--fs-xs); color: var(--muted); }
.nums { margin-left: auto; display: flex; gap: 16px; font-size: var(--fs-sm); color: var(--text-2); }
.nums b { font-size: var(--fs-lg); font-weight: 600; color: var(--text); margin-right: 3px; }
.nums b.warn { color: var(--warning); }
.acts { margin-left: auto; }

.list { display: flex; flex-direction: column; }
.dev { border-bottom: 1px solid var(--border); }
.dev:last-child { border-bottom: none; }
.head {
  display: flex; align-items: center; gap: 10px; padding: 10px 0;
  width: 100%; border: 0; background: transparent; color: inherit; font: inherit; text-align: left;
  cursor: pointer; user-select: none;
}
.head:hover { background: var(--hover); }
.head:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.caret { color: var(--muted); transition: transform .15s; font-size: var(--fs-lg); line-height: 1; }
.caret.open { transform: rotate(90deg); }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); flex: none; }
.dot.on { background: var(--success); }
.nm { font-weight: 600; }
.id { color: var(--text-2); }
.addr { color: var(--muted); }
.inst { color: var(--muted); margin-left: 4px; }
.seen { margin-left: auto; font-size: var(--fs-xs); color: var(--muted); white-space: nowrap; }

.tags { padding: 4px 0 14px 26px; }
.last-values-note, .failure { margin-bottom: 10px; }
.failure p { margin: 0 0 6px; }
.failure-meta { color: var(--text-2); font-size: var(--fs-xs); overflow-wrap: anywhere; }
.service-selector { max-width: 420px; margin: 8px 0 12px; }
.service-group td { color: var(--primary); font-weight: 600; background: var(--sidebar); }
.tag-pagination { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin: 12px 0; }
.trend-action { width: 1%; white-space: nowrap; }
.compact-meta { display: none; }
.trend-button { min-width: 104px; }
.trend-button:not(.is-open) { background: rgba(var(--primary-glow), .06); }
.trend-button:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.trend-content { contain: inline-size; }
.trend > td { padding: 10px 6px 14px; }
.trend .hint { margin: 8px 0 0; font-size: var(--fs-xs); color: var(--text-3); line-height: 1.7; }
.more, .note, .idle { margin: 10px 0 0; font-size: var(--fs-xs); color: var(--muted); }
.empty-tip { margin: 0 0 10px; font-size: var(--fs-sm); color: var(--muted); }

table { border-collapse: collapse; width: 100%; }
th, td { padding: 6px 10px; text-align: left; border-bottom: 1px solid var(--border); }
thead th { font-size: var(--fs-xs); font-weight: 600; color: var(--text-2); white-space: nowrap; }
tbody tr:last-child td { border-bottom: none; }
.r { text-align: right; }
.unit { margin-left: 4px; font-size: var(--fs-xs); color: var(--muted); }
.muted { color: var(--muted); }

.ptable { overflow-x: auto; }
.unmanaged { margin-left: 8px; }
.unknown { margin-top: 12px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.cnt { margin-left: 5px; color: var(--muted); }

.page :deep(code) { background: var(--grey100); padding: 1px 5px; border-radius: 4px; }

@media (max-width: 700px) {
  .addr, .inst { display: none; }
  .nums { width: 100%; margin-left: 0; }
  .tags { padding-left: 0; }
  .tags .point-id, .tags .point-quality, .tags .point-updated { display: none; }
  .tags th, .tags td { padding-left: 4px; padding-right: 4px; }
  .point-name { overflow-wrap: anywhere; }
  .compact-meta { display: block; font-size: var(--fs-xs); color: var(--muted); }
  .compact-meta.quality-warning { color: var(--warning); }
  .head { flex-wrap: wrap; gap: 6px; }
  .head .id { overflow-wrap: anywhere; }
  .trend-button { min-width: 96px; }
}
</style>
