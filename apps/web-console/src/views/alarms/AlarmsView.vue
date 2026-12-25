<script setup lang="ts">
/**
 * 点位告警：活动告警、告警记录、规则、Webhook。
 *
 * 判权都在 Manager：列表按实例授权过滤；确认 / 抑制要该实例的 operate 授权（后端在每条上给出 operable）；
 * 规则与 Webhook 只有 system:manage 能改。这里按权限收起按钮只是为了不摆出必然失败的入口。
 * 异常检测规则另有学习状态（列表里每条带 anomaly）、批量开启和重新学习。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  NAlert, NButton, NCheckbox, NCheckboxGroup, NEmpty, NForm, NFormItem, NInput, NInputNumber, NModal, NSelect, NSpin, NSwitch, NTab, NTabs, NTag,
  useDialog, useMessage,
} from 'naive-ui';
import { api, ApiError } from '../../api/client';
import type { FieldDeviceRecord, FieldTagRecord, Instance } from '../../api/types';
import { can } from '../../api/permissions';
import {
  alarmsApi, type AlarmPhase, type AnomalyDetector, type AnomalySensitivity, type AnomalyStatus, type PointAlarm, type PointAlarmEvent, type PointRule,
  type RuleKind, type RuleOperator, type Severity, type WebhookSettings,
} from '../../api/alarms-api';
import FieldHelp from '../../components/FieldHelp.vue';
import { formatTime, t, type Key, serverText } from '../../i18n/index.ts';
import { formatFieldValue } from '../edge/field-value.ts';
import {
  DETECTORS, KINDS, OPERATORS, SENSITIVITIES, SEVERITIES, SUPPRESS_MINUTES, alarmDisplay, emptyRule, formOf, generateSecret, learningState, pointPath,
  rangeText, ruleProblem, sortAlarms, switchKind, toInput,
  type AlarmDisplay, type RuleForm, type RuleProblem,
} from './alarm-rules.ts';

type Tab = 'active' | 'events' | 'rules' | 'webhook';
const TABS: readonly Tab[] = ['active', 'events', 'rules', 'webhook'];

const route = useRoute();
const router = useRouter();
const message = useMessage();
const dialog = useDialog();
const canManage = computed(() => can('system:manage'));
const initialTab = typeof route.query.tab === 'string' && (TABS as readonly string[]).includes(route.query.tab) ? route.query.tab as Tab : 'active';
const tab = ref<Tab>(initialTab === 'webhook' && !can('system:manage') ? 'active' : initialTab);
watch(tab, (value) => { void router.replace({ query: { ...route.query, tab: value === 'active' ? undefined : value } }); });

// ── 文案映射 ─────────────────────────────────────────────
const DISPLAY_KEYS: Record<AlarmDisplay, Key> = {
  active: 'alarms.display.active', acknowledged: 'alarms.display.acknowledged', pending: 'alarms.display.pending',
  suppressed: 'alarms.display.suppressed', normal: 'alarms.display.normal', disabled: 'alarms.display.disabled',
};
const DISPLAY_TAG: Record<AlarmDisplay, 'error' | 'warning' | 'info' | 'success' | 'default'> = {
  active: 'error', acknowledged: 'warning', pending: 'info', suppressed: 'default', normal: 'success', disabled: 'default',
};
const SEVERITY_KEYS: Record<Severity, Key> = { critical: 'alarms.severity.critical', warning: 'alarms.severity.warning', info: 'alarms.severity.info' };
const SEVERITY_TAG: Record<Severity, 'error' | 'warning' | 'info'> = { critical: 'error', warning: 'warning', info: 'info' };
const KIND_KEYS: Record<RuleKind, Key> = { threshold: 'alarms.kinds.threshold', rate: 'alarms.kinds.rate', stale: 'alarms.kinds.stale', anomaly: 'alarms.kinds.anomaly' };
const DETECTOR_KEYS: Record<AnomalyDetector, Key> = { spike: 'alarms.detectors.spike', stuck: 'alarms.detectors.stuck', profile: 'alarms.detectors.profile' };
const SENSITIVITY_LEVEL_KEYS: Record<AnomalySensitivity, Key> = { low: 'alarms.sensitivities.low', medium: 'alarms.sensitivities.medium', high: 'alarms.sensitivities.high' };
const OPERATOR_KEYS: Record<RuleOperator, Key> = {
  '>': 'alarms.operators.gt', '>=': 'alarms.operators.gte', '<': 'alarms.operators.lt', '<=': 'alarms.operators.lte', '==': 'alarms.operators.eq', '!=': 'alarms.operators.ne',
};
const PHASE_KEYS: Record<AlarmPhase, Key> = {
  triggered: 'alarms.events.phases.triggered', recovered: 'alarms.events.phases.recovered', acknowledged: 'alarms.events.phases.acknowledged',
  suppressed: 'alarms.events.phases.suppressed', unsuppressed: 'alarms.events.phases.unsuppressed', cleared: 'alarms.events.phases.cleared',
};
const PHASE_TAG: Record<AlarmPhase, 'error' | 'success' | 'warning' | 'default' | 'info'> = {
  triggered: 'error', recovered: 'success', acknowledged: 'warning', suppressed: 'default', unsuppressed: 'info', cleared: 'default',
};
const DELIVERY_KEYS: Record<PointAlarmEvent['webhook'], Key> = {
  none: 'alarms.events.delivery.none', pending: 'alarms.events.delivery.pending', delivered: 'alarms.events.delivery.delivered', failed: 'alarms.events.delivery.failed',
};
const PROBLEM_KEYS: Record<RuleProblem, Key> = {
  name: 'alarms.form.problems.name', point: 'alarms.form.problems.point', threshold: 'alarms.form.problems.threshold',
  deadband: 'alarms.form.problems.deadband', rate: 'alarms.form.problems.rate', stale: 'alarms.form.problems.stale', delay: 'alarms.form.problems.delay',
  detectors: 'alarms.form.problems.detectors',
};
const SUPPRESS_KEYS: Record<typeof SUPPRESS_MINUTES[number], Key> = {
  30: 'alarms.active.minutes.m30', 60: 'alarms.active.minutes.h1', 240: 'alarms.active.minutes.h4', 480: 'alarms.active.minutes.h8', 1440: 'alarms.active.minutes.d1',
};

const lookup = <K extends string>(table: Record<K, Key>, value: string) => Object.hasOwn(table, value) ? t(table[value as K]) : value;
function conditionLabel(rule: Pick<PointRule, 'kind' | 'operator' | 'threshold' | 'deadband' | 'ratePerMinute' | 'staleSec' | 'sensitivity' | 'detectors'>): string {
  if (rule.kind === 'anomaly') {
    return t('alarms.condition.anomaly', {
      detectors: (rule.detectors ?? DETECTORS).map((d) => lookup(DETECTOR_KEYS, d)).join(' / '),
      sensitivity: lookup(SENSITIVITY_LEVEL_KEYS, rule.sensitivity ?? 'medium'),
    });
  }
  if (rule.kind === 'rate') return t('alarms.condition.rate', { value: rule.ratePerMinute ?? '—' });
  if (rule.kind === 'stale') return t('alarms.condition.stale', { seconds: rule.staleSec ?? '—' });
  const op = rule.operator ? lookup(OPERATOR_KEYS, rule.operator) : '';
  return rule.deadband
    ? t('alarms.condition.thresholdDeadband', { op, value: rule.threshold ?? '—', deadband: rule.deadband })
    : t('alarms.condition.threshold', { op, value: rule.threshold ?? '—' });
}
const valueLabel = (value: unknown) => (value === null || value === undefined ? '—' : formatFieldValue(value).display);
/** 异常检测学到哪一步：一句话，加上此刻的正常范围（学满时段偏离后才有） */
function learningLabel(status: AnomalyStatus | null | undefined, detectors: readonly AnomalyDetector[] | null | undefined): string {
  const state = learningState(status, detectors ?? null);
  const head = state.state === 'learning' ? t('alarms.learning.learning', { percent: state.percent })
    : state.state === 'unsupported' ? t(state.pointClass === 'discrete' ? 'alarms.learning.discrete' : 'alarms.learning.constant')
    : state.state === 'partial' ? t('alarms.learning.partial', { days: state.daysLeft })
    : state.state === 'ready' ? t('alarms.learning.ready') : t('alarms.learning.none');
  return status?.band ? `${head} · ${t('alarms.learning.band', { range: rangeText(status.band) })}` : head;
}

// ── 数据 ─────────────────────────────────────────────────
const alarms = ref<PointAlarm[]>([]);
const counts = ref({ active: 0, unacknowledged: 0 });
const rules = ref<PointRule[]>([]);
const events = ref<PointAlarmEvent[]>([]);
const nextCursor = ref<number | null>(null);
const instances = ref<Instance[]>([]);
const webhook = ref<WebhookSettings | null>(null);
const loading = ref(true);
const loadingMore = ref(false);
const error = ref('');
const showNormal = ref(false);

const names = computed(() => new Map(instances.value.map((i) => [i.id, i.name])));
const instanceLabel = (id: string) => names.value.get(id) ?? id;
const activeRows = computed(() => sortAlarms(showNormal.value ? alarms.value : alarms.value.filter((a) => ['active', 'acknowledged', 'pending', 'suppressed'].includes(alarmDisplay(a)))));
const ruleMap = computed(() => new Map(rules.value.map((r) => [r.id, r])));
const alarmMap = computed(() => new Map(alarms.value.map((a) => [a.ruleId, a])));

function failed(e: unknown, fallback: Key = 'alarms.toast.failed') {
  if (e instanceof ApiError && e.status === 401) { void router.replace({ name: 'login', query: { redirect: route.fullPath } }); return; }
  message.error(e instanceof Error && e.message ? e.message : t(fallback));
}

async function loadActive() {
  const [list, ruleList] = await Promise.all([alarmsApi.list(), alarmsApi.rules()]);
  alarms.value = list.items; counts.value = { active: list.active, unacknowledged: list.unacknowledged };
  rules.value = ruleList.items;
}
async function loadEvents(more = false) {
  if (more) loadingMore.value = true;
  try {
    const page = await alarmsApi.events({ limit: 50, before: more && nextCursor.value !== null ? nextCursor.value : undefined });
    events.value = more ? [...events.value, ...page.items] : page.items;
    nextCursor.value = page.nextCursor;
  } finally { loadingMore.value = false; }
}
async function loadWebhook() { if (canManage.value) webhook.value = await alarmsApi.webhook(); }
async function load() {
  error.value = '';
  try {
    const [, , , list] = await Promise.all([loadActive(), loadEvents(), loadWebhook(), api.instances().catch(() => ({ instances: [] as Instance[] }))]);
    instances.value = list.instances;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) { await router.replace({ name: 'login', query: { redirect: route.fullPath } }); return; }
    error.value = e instanceof Error && e.message ? e.message : t('alarms.loadFailed');
  } finally { loading.value = false; }
}
/** 活动告警页开着时 15 秒刷新一次；后台标签页不刷 */
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  void load();
  timer = setInterval(() => {
    if (document.hidden || tab.value !== 'active') return;
    loadActive().catch(() => { /* 保留上次结果 */ });
  }, 15_000);
});
onBeforeUnmount(() => { if (timer) clearInterval(timer); });
watch(tab, (value) => {
  if (value === 'events') loadEvents().catch(failed);
  if (value === 'active' || value === 'rules') loadActive().catch(failed);
  if (value === 'webhook') loadWebhook().catch(failed);
});

// ── 确认 / 抑制 ─────────────────────────────────────────
const ackTarget = ref<PointAlarm | null>(null);
const ackNote = ref('');
const suppressTarget = ref<PointAlarm | null>(null);
const suppressMinutes = ref<number>(60);
const acting = ref(false);
const suppressOptions = computed(() => SUPPRESS_MINUTES.map((value) => ({ value, label: t(SUPPRESS_KEYS[value]) })));

function openAck(alarm: PointAlarm) { ackTarget.value = alarm; ackNote.value = ''; }
async function submitAck() {
  if (!ackTarget.value) return;
  acting.value = true;
  try {
    await alarmsApi.acknowledge(ackTarget.value.ruleId, ackNote.value.trim());
    message.success(t('alarms.toast.acked'));
    ackTarget.value = null;
    await loadActive();
  } catch (e) { failed(e); } finally { acting.value = false; }
}
function openSuppress(alarm: PointAlarm) { suppressTarget.value = alarm; suppressMinutes.value = 60; }
async function submitSuppress() {
  if (!suppressTarget.value) return;
  acting.value = true;
  try {
    await alarmsApi.suppress(suppressTarget.value.ruleId, suppressMinutes.value);
    message.success(t('alarms.toast.suppressed'));
    suppressTarget.value = null;
    await loadActive();
  } catch (e) { failed(e); } finally { acting.value = false; }
}
async function unsuppress(alarm: PointAlarm) {
  try { await alarmsApi.suppress(alarm.ruleId, 0); message.success(t('alarms.toast.unsuppressed')); await loadActive(); } catch (e) { failed(e); }
}

// ── 规则 ─────────────────────────────────────────────────
const showRule = ref(false);
const editing = ref<PointRule | null>(null);
const form = ref<RuleForm>(emptyRule());
const devices = ref<FieldDeviceRecord[]>([]);
const tags = ref<FieldTagRecord[]>([]);
const savingRule = ref(false);
const instanceOptions = computed(() => instances.value.map((i) => ({ label: `${i.name} (${i.id})`, value: i.id })));
const deviceOptions = computed(() => {
  const options = devices.value.map((d) => ({ label: d.name && d.name !== d.nodeId ? `${d.name} (${d.nodeId})` : d.nodeId, value: d.nodeId }));
  if (form.value.nodeId && !options.some((o) => o.value === form.value.nodeId)) options.unshift({ label: form.value.nodeId, value: form.value.nodeId });
  return options;
});
const POINT_SEP = '\u0001';
const pointValue = computed({
  get: () => (form.value.tagId ? `${form.value.serviceCode}${POINT_SEP}${form.value.tagId}` : null),
  set: (value: string | null) => {
    const [serviceCode = '', tagId = ''] = (value ?? '').split(POINT_SEP);
    form.value.serviceCode = serviceCode; form.value.tagId = tagId;
  },
});
const pointOptions = computed(() => {
  const options = tags.value.map((tag) => ({
    value: `${tag.serviceCode}${POINT_SEP}${tag.tagId}`,
    label: [tag.tagId, tag.name && tag.name !== tag.tagId ? tag.name : '', tag.serviceCode && tag.serviceCode !== 'default' ? `(${tag.serviceCode})` : '', tag.unit ? `[${tag.unit}]` : '']
      .filter(Boolean).join(' '),
  }));
  if (pointValue.value && !options.some((o) => o.value === pointValue.value)) options.unshift({ value: pointValue.value, label: form.value.tagId });
  return options;
});
const kindOptions = computed(() => KINDS.map((value) => ({ value, label: t(KIND_KEYS[value]) })));
const operatorOptions = computed(() => OPERATORS.map((value) => ({ value, label: `${value}  ${t(OPERATOR_KEYS[value])}` })));
const severityOptions = computed(() => SEVERITIES.map((value) => ({ value, label: t(SEVERITY_KEYS[value]) })));
const equality = computed(() => form.value.operator === '==' || form.value.operator === '!=');

async function loadDevices(instanceId: string) {
  devices.value = [];
  if (!instanceId) return;
  try { devices.value = (await api.fieldDevices(instanceId)).devices; } catch { /* 设备列表读不到时仍可保留原值 */ }
}
async function loadTags(instanceId: string, nodeId: string) {
  tags.value = [];
  if (!instanceId || !nodeId) return;
  try { tags.value = (await api.fieldTags(instanceId, nodeId)).tags; } catch { /* 同上 */ }
}
function onInstance(value: string) {
  form.value.instanceId = value; form.value.nodeId = ''; form.value.serviceCode = ''; form.value.tagId = '';
  tags.value = [];
  void loadDevices(value);
}
function onDevice(value: string) {
  form.value.nodeId = value; form.value.serviceCode = ''; form.value.tagId = '';
  void loadTags(form.value.instanceId, value);
}
function openRule(rule?: PointRule) {
  editing.value = rule ?? null;
  form.value = rule ? formOf(rule) : emptyRule(instances.value.length === 1 ? instances.value[0]!.id : '');
  devices.value = []; tags.value = [];
  if (form.value.instanceId) void loadDevices(form.value.instanceId);
  if (rule) void loadTags(rule.instanceId, rule.nodeId);
  showRule.value = true;
}
async function submitRule() {
  const problem = ruleProblem(form.value);
  if (problem) { message.warning(t(PROBLEM_KEYS[problem])); return; }
  savingRule.value = true;
  try {
    const input = toInput(form.value);
    if (editing.value) await alarmsApi.updateRule(editing.value.id, { ...input, revision: editing.value.revision });
    else await alarmsApi.createRule(input);
    message.success(t('alarms.toast.ruleSaved'));
    showRule.value = false;
    await loadActive();
  } catch (e) { failed(e); } finally { savingRule.value = false; }
}
function onKind(kind: RuleKind) {
  form.value = editing.value ? { ...form.value, kind } : switchKind(form.value, kind);
}
function confirmRelearn(rule: PointRule) {
  dialog.warning({
    title: t('alarms.rules.relearnTitle', { name: rule.name }),
    content: t('alarms.rules.relearnContent'),
    positiveText: t('alarms.rules.relearn'), negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      try { await alarmsApi.relearn(rule.id); message.success(t('alarms.toast.relearned')); await loadActive(); } catch (e) { failed(e); }
    },
  });
}

// ── 为设备开启异常检测 ──────────────────────────────────
const showEnable = ref(false);
const enableForm = ref<{ instanceId: string; nodeId: string; sensitivity: AnomalySensitivity; detectors: AnomalyDetector[]; severity: Severity }>(
  { instanceId: '', nodeId: '', sensitivity: 'medium', detectors: [...DETECTORS], severity: 'warning' });
const enabling = ref(false);
const sensitivityOptions = computed(() => SENSITIVITIES.map((value) => ({ value, label: t(SENSITIVITY_LEVEL_KEYS[value]) })));
const detectorOptions = computed(() => DETECTORS.map((value) => ({ value, label: t(DETECTOR_KEYS[value]) })));
const enableDeviceOptions = computed(() => devices.value.map((d) => ({ label: d.name && d.name !== d.nodeId ? `${d.name} (${d.nodeId})` : d.nodeId, value: d.nodeId })));
function openEnable() {
  const only = instances.value.length === 1 ? instances.value[0]!.id : '';
  enableForm.value = { instanceId: only, nodeId: '', sensitivity: 'medium', detectors: [...DETECTORS], severity: 'warning' };
  devices.value = [];
  if (only) void loadDevices(only);
  showEnable.value = true;
}
function onEnableInstance(value: string) {
  enableForm.value.instanceId = value; enableForm.value.nodeId = '';
  void loadDevices(value);
}
async function submitEnable() {
  const body = enableForm.value;
  if (!body.instanceId || !body.nodeId) { message.warning(t('alarms.form.problems.point')); return; }
  if (!body.detectors.length) { message.warning(t('alarms.form.problems.detectors')); return; }
  enabling.value = true;
  try {
    const result = await alarmsApi.enableAnomaly(body);
    if (result.created.length) message.success(t('alarms.enable.result', { created: result.created.length, skipped: result.skipped.length }));
    else message.warning(t('alarms.enable.nothing', { reasons: [...new Set(result.skipped.map((s) => serverText(s.reason)))].join(t('common.listSeparator')) || '—' }));
    showEnable.value = false;
    await loadActive();
  } catch (e) { failed(e); } finally { enabling.value = false; }
}

function confirmDelete(rule: PointRule) {
  dialog.warning({
    title: t('alarms.rules.deleteTitle', { name: rule.name }),
    content: t('alarms.rules.deleteContent'),
    positiveText: t('alarms.rules.delete'), negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      try { await alarmsApi.deleteRule(rule.id); message.success(t('alarms.toast.ruleDeleted')); await loadActive(); } catch (e) { failed(e); }
    },
  });
}

// ── Webhook ──────────────────────────────────────────────
const hook = ref({ enabled: false, url: '', secret: '' });
const generated = ref(false);
const savingHook = ref(false);
const testing = ref(false);
watch(webhook, (value) => { if (value) { hook.value = { enabled: value.enabled, url: value.url, secret: '' }; generated.value = false; } });
function newSecret() { hook.value.secret = generateSecret(); generated.value = true; }
async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); message.success(t('alarms.toast.copied')); } catch { message.warning(t('alarms.toast.copyBlocked')); }
}
async function saveHook() {
  if (!webhook.value) return;
  savingHook.value = true;
  try {
    webhook.value = await alarmsApi.saveWebhook({
      revision: webhook.value.revision, enabled: hook.value.enabled, url: hook.value.url.trim(),
      ...(hook.value.secret ? { secret: hook.value.secret } : {}),
    });
    message.success(t('alarms.toast.webhookSaved'));
  } catch (e) { failed(e); } finally { savingHook.value = false; }
}
async function testHook() {
  testing.value = true;
  try {
    const result = await alarmsApi.testWebhook();
    if (result.ok) message.success(t('alarms.webhook.testOk', { status: result.status ?? '' }));
    else message.error(t('alarms.webhook.testFailed', { error: result.error ?? '' }));
  } catch (e) { failed(e); } finally { testing.value = false; }
}
</script>

<template>
  <div class="page">
    <div class="bar">
      <div>
        <h2>{{ t('alarms.title') }}</h2>
        <p class="intro">{{ t('alarms.intro') }}</p>
      </div>
      <div class="bar-side">
        <NTag v-if="counts.active" type="error" :bordered="false">{{ t('alarms.counts.active', { count: counts.active }) }}</NTag>
        <NTag v-if="counts.unacknowledged" type="warning" :bordered="false">{{ t('alarms.counts.unacknowledged', { count: counts.unacknowledged }) }}</NTag>
        <NButton v-if="canManage" text type="primary" @click="router.push({ name: 'settings', query: { tab: 'alerts' } })">{{ t('alarms.opsLink') }}</NButton>
      </div>
    </div>

    <NAlert v-if="error" type="error" :bordered="false">{{ error }}</NAlert>

    <NTabs v-model:value="tab" type="line" animated>
      <NTab name="active">{{ t('alarms.tabs.active') }}</NTab>
      <NTab name="events">{{ t('alarms.tabs.events') }}</NTab>
      <NTab name="rules">{{ t('alarms.tabs.rules') }}</NTab>
      <NTab v-if="canManage" name="webhook">{{ t('alarms.tabs.webhook') }}</NTab>
    </NTabs>

    <NSpin :show="loading">
      <!-- 活动告警 -->
      <div v-if="tab === 'active'" class="card">
        <div class="ch">
          <NCheckbox v-model:checked="showNormal">{{ t('alarms.active.showNormal') }}</NCheckbox>
        </div>
        <NEmpty v-if="!loading && !activeRows.length" :description="rules.length ? t('alarms.active.empty') : t('alarms.active.emptyNoRules')" style="padding: 32px 0" />
        <div v-else-if="activeRows.length" class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{{ t('alarms.active.state') }}</th><th>{{ t('alarms.active.severity') }}</th><th>{{ t('alarms.active.rule') }}</th>
                <th>{{ t('alarms.active.instance') }}</th><th>{{ t('alarms.active.point') }}</th><th>{{ t('alarms.active.value') }}</th>
                <th>{{ t('alarms.active.since') }}</th><th class="ops" />
              </tr>
            </thead>
            <tbody>
              <tr v-for="a in activeRows" :key="a.ruleId" :class="{ off: ['normal', 'disabled'].includes(alarmDisplay(a)) }">
                <td>
                  <NTag size="small" :type="DISPLAY_TAG[alarmDisplay(a)]">{{ t(DISPLAY_KEYS[alarmDisplay(a)]) }}</NTag>
                  <small v-if="a.acknowledgedAt">{{ t('alarms.active.ackedBy', { user: a.acknowledgedBy ?? '—', time: formatTime(a.acknowledgedAt) }) }}</small>
                  <small v-if="a.suppressedUntil">{{ t('alarms.active.suppressedUntil', { time: formatTime(a.suppressedUntil) }) }}</small>
                </td>
                <td><NTag size="small" :bordered="false" :type="SEVERITY_TAG[a.severity]">{{ t(SEVERITY_KEYS[a.severity]) }}</NTag></td>
                <td>
                  <span class="nm">{{ a.ruleName }}</span>
                  <small v-if="ruleMap.get(a.ruleId)">{{ conditionLabel(ruleMap.get(a.ruleId)!) }}</small>
                  <small v-if="a.kind === 'anomaly'">{{ learningLabel(a.anomaly, ruleMap.get(a.ruleId)?.detectors) }}</small>
                </td>
                <td>{{ instanceLabel(a.instanceId) }}</td>
                <td class="mono">{{ pointPath(a) }}</td>
                <td class="mono">{{ valueLabel(a.lastValue) }}<small v-if="a.lastAt">{{ formatTime(a.lastAt) }}</small></td>
                <td>{{ a.triggeredAt ? formatTime(a.triggeredAt) : '—' }}</td>
                <td class="ops">
                  <template v-if="a.operable">
                    <NButton v-if="a.status === 'active' && !a.acknowledgedAt" size="tiny" type="primary" @click="openAck(a)">{{ t('alarms.active.ack') }}</NButton>
                    <NButton v-if="a.suppressedUntil" size="tiny" @click="unsuppress(a)">{{ t('alarms.active.unsuppress') }}</NButton>
                    <NButton v-else-if="a.enabled" size="tiny" @click="openSuppress(a)">{{ t('alarms.active.suppress') }}</NButton>
                  </template>
                  <small v-else-if="a.status === 'active'">{{ t('alarms.active.noPermission') }}</small>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 告警记录 -->
      <div v-else-if="tab === 'events'" class="card">
        <NEmpty v-if="!loading && !events.length" :description="t('alarms.events.empty')" style="padding: 32px 0" />
        <div v-else-if="events.length" class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{{ t('alarms.events.time') }}</th><th>{{ t('alarms.events.phase') }}</th><th>{{ t('alarms.events.rule') }}</th>
                <th>{{ t('alarms.events.instance') }}</th><th>{{ t('alarms.events.point') }}</th><th>{{ t('alarms.events.value') }}</th>
                <th>{{ t('alarms.events.actor') }}</th><th>{{ t('alarms.events.webhook') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="e in events" :key="e.id">
                <td>{{ formatTime(e.occurredAt) }}</td>
                <td>
                  <NTag size="small" :type="PHASE_TAG[e.phase]">{{ lookup(PHASE_KEYS, e.phase) }}</NTag>
                  <NTag size="small" :bordered="false" :type="SEVERITY_TAG[e.severity]" class="sev">{{ t(SEVERITY_KEYS[e.severity]) }}</NTag>
                </td>
                <td><span class="nm">{{ e.ruleName }}</span></td>
                <td>{{ instanceLabel(e.instanceId) }}</td>
                <td class="mono">{{ pointPath(e) }}</td>
                <td class="mono">
                  {{ valueLabel(e.value) }}
                  <small v-if="e.anomaly">{{ lookup(DETECTOR_KEYS, e.anomaly.detector) }}<template v-if="e.anomaly.expected"> · {{ t('alarms.learning.expected', { range: rangeText(e.anomaly.expected) }) }}</template></small>
                </td>
                <td>{{ e.actor || '—' }}</td>
                <td :title="serverText(e.lastError)">{{ lookup(DELIVERY_KEYS, e.webhook) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="nextCursor !== null" class="more">
          <NButton size="small" :loading="loadingMore" @click="loadEvents(true).catch(failed)">{{ t('alarms.events.loadMore') }}</NButton>
        </div>
      </div>

      <!-- 规则 -->
      <div v-else-if="tab === 'rules'" class="card">
        <div class="ch">
          <span v-if="!canManage" class="hint">{{ t('alarms.rules.readOnly') }}</span>
          <NButton v-if="canManage" size="small" class="ch-action" @click="openEnable()">{{ t('alarms.rules.enableDevice') }}</NButton>
          <NButton v-if="canManage" size="small" type="primary" @click="openRule()">{{ t('alarms.rules.add') }}</NButton>
        </div>
        <NEmpty v-if="!loading && !rules.length" :description="t('alarms.rules.empty')" style="padding: 32px 0" />
        <div v-else-if="rules.length" class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{{ t('alarms.rules.name') }}</th><th>{{ t('alarms.rules.point') }}</th><th>{{ t('alarms.rules.condition') }}</th>
                <th>{{ t('alarms.rules.timing') }}</th><th>{{ t('alarms.rules.severity') }}</th><th>{{ t('alarms.rules.enabled') }}</th>
                <th>{{ t('alarms.rules.updated') }}</th><th class="ops" />
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in rules" :key="r.id" :class="{ off: !r.enabled }">
                <td><span class="nm">{{ r.name }}</span></td>
                <td>{{ instanceLabel(r.instanceId) }}<small class="mono">{{ pointPath(r) }}</small></td>
                <td>
                  {{ lookup(KIND_KEYS, r.kind) }}<small>{{ conditionLabel(r) }}</small>
                  <small v-if="r.kind === 'anomaly'">{{ learningLabel(alarmMap.get(r.id)?.anomaly, r.detectors) }}</small>
                </td>
                <td>{{ r.kind === 'stale' ? t('alarms.rules.timingStale', { recovery: r.recoverySec }) : t('alarms.rules.timingValue', { delay: r.delaySec, recovery: r.recoverySec }) }}</td>
                <td><NTag size="small" :bordered="false" :type="SEVERITY_TAG[r.severity]">{{ t(SEVERITY_KEYS[r.severity]) }}</NTag></td>
                <td>{{ r.enabled ? t('alarms.rules.on') : t('alarms.rules.off') }}</td>
                <td>{{ t('alarms.rules.updatedMeta', { user: r.updatedBy, time: formatTime(r.updatedAt) }) }}</td>
                <td class="ops">
                  <template v-if="canManage">
                    <NButton size="tiny" @click="openRule(r)">{{ t('alarms.rules.edit') }}</NButton>
                    <NButton v-if="r.kind === 'anomaly'" size="tiny" @click="confirmRelearn(r)">{{ t('alarms.rules.relearn') }}</NButton>
                    <NButton size="tiny" type="error" secondary @click="confirmDelete(r)">{{ t('alarms.rules.delete') }}</NButton>
                  </template>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Webhook -->
      <div v-else-if="tab === 'webhook' && canManage" class="card">
        <p class="hint">{{ t('alarms.webhook.intro') }}</p>
        <div v-if="webhook" class="hook-status">
          <span>{{ t('alarms.webhook.pending', { count: webhook.pending }) }}</span>
          <span>{{ t('alarms.webhook.failed', { count: webhook.failed }) }}</span>
          <span v-if="webhook.lastDeliveredAt">{{ t('alarms.webhook.lastDelivered', { time: formatTime(webhook.lastDeliveredAt) }) }}</span>
          <span v-if="webhook.lastError" class="err">{{ t('alarms.webhook.lastError', { error: serverText(webhook.lastError) }) }}</span>
        </div>
        <NForm v-if="webhook" label-placement="top" size="small" class="hook-form" @submit.prevent="saveHook">
          <NFormItem :label="t('alarms.webhook.enabled')"><NSwitch v-model:value="hook.enabled" /></NFormItem>
          <NFormItem>
            <template #label>
              {{ t('alarms.webhook.url') }}
              <FieldHelp><p>{{ t('alarms.webhook.urlHelp') }}</p></FieldHelp>
            </template>
            <NInput v-model:value="hook.url" class="mono" maxlength="512" :placeholder="t('alarms.webhook.urlPlaceholder')" />
          </NFormItem>
          <NFormItem :label="t('alarms.webhook.secret')">
            <div class="secret-row">
              <NInput v-model:value="hook.secret" class="mono" maxlength="256" :type="generated ? 'text' : 'password'" show-password-on="click"
                      :placeholder="webhook.secretSet ? t('alarms.webhook.secretPlaceholder') : t('alarms.webhook.secretNotSet')" />
              <NButton @click="newSecret">{{ t('alarms.webhook.generate') }}</NButton>
              <NButton v-if="generated && hook.secret" @click="copy(hook.secret)">{{ t('common.copy') }}</NButton>
            </div>
          </NFormItem>
          <p class="hint">{{ webhook.secretSet ? t('alarms.webhook.secretSet') : t('alarms.webhook.secretNotSet') }}</p>
          <NAlert v-if="generated" type="warning" :bordered="false" size="small">{{ t('alarms.webhook.generated') }}</NAlert>
          <p class="hint mono-hint">{{ t('alarms.webhook.signature') }}</p>
          <div class="foot">
            <NButton size="small" :loading="testing" :disabled="!webhook.secretSet || !webhook.url" @click="testHook">{{ t('alarms.webhook.test') }}</NButton>
            <NButton size="small" type="primary" :loading="savingHook" @click="saveHook">{{ t('alarms.webhook.save') }}</NButton>
          </div>
          <p v-if="webhook.updatedAt" class="hint">{{ t('alarms.webhook.updatedMeta', { user: webhook.updatedBy, time: formatTime(webhook.updatedAt) }) }}</p>
        </NForm>
      </div>
    </NSpin>

    <!-- 确认 -->
    <NModal :show="ackTarget !== null" preset="card" :title="ackTarget ? t('alarms.active.ackTitle', { name: ackTarget.ruleName }) : ''" style="width: 480px"
            @update:show="(v) => { if (!v) ackTarget = null; }">
      <p class="hint">{{ t('alarms.active.ackHint') }}</p>
      <NForm label-placement="top" size="small" @submit.prevent="submitAck">
        <NFormItem :label="t('alarms.active.ackNote')">
          <NInput v-model:value="ackNote" maxlength="200" :placeholder="t('alarms.active.ackNotePlaceholder')" />
        </NFormItem>
      </NForm>
      <template #footer>
        <div class="foot">
          <NButton size="small" @click="ackTarget = null">{{ t('common.cancel') }}</NButton>
          <NButton size="small" type="primary" :loading="acting" @click="submitAck">{{ t('alarms.active.ack') }}</NButton>
        </div>
      </template>
    </NModal>

    <!-- 抑制 -->
    <NModal :show="suppressTarget !== null" preset="card" :title="suppressTarget ? t('alarms.active.suppressTitle', { name: suppressTarget.ruleName }) : ''" style="width: 480px"
            @update:show="(v) => { if (!v) suppressTarget = null; }">
      <p class="hint">{{ t('alarms.active.suppressHint') }}</p>
      <NForm label-placement="top" size="small">
        <NFormItem :label="t('alarms.active.suppressFor')"><NSelect v-model:value="suppressMinutes" :options="suppressOptions" /></NFormItem>
      </NForm>
      <template #footer>
        <div class="foot">
          <NButton size="small" @click="suppressTarget = null">{{ t('common.cancel') }}</NButton>
          <NButton size="small" type="primary" :loading="acting" @click="submitSuppress">{{ t('alarms.active.suppress') }}</NButton>
        </div>
      </template>
    </NModal>

    <!-- 规则表单 -->
    <NModal v-model:show="showRule" preset="card" :title="editing ? t('alarms.form.titleEdit') : t('alarms.form.titleCreate')" style="width: 640px">
      <NAlert v-if="editing" type="info" :bordered="false" size="small" style="margin-bottom: 12px">{{ t('alarms.form.editNote') }}</NAlert>
      <NForm label-placement="top" size="small" @submit.prevent="submitRule">
        <NFormItem :label="t('alarms.form.name')">
          <NInput v-model:value="form.name" maxlength="64" :placeholder="t('alarms.form.namePlaceholder')" />
        </NFormItem>
        <div class="two">
          <NFormItem :label="t('alarms.form.instance')">
            <NSelect :value="form.instanceId || null" filterable :options="instanceOptions" @update:value="onInstance" />
          </NFormItem>
          <NFormItem :label="t('alarms.form.device')">
            <NSelect :value="form.nodeId || null" filterable tag :options="deviceOptions" :disabled="!form.instanceId"
                     :placeholder="t('alarms.form.devicePlaceholder')" @update:value="onDevice" />
          </NFormItem>
        </div>
        <NFormItem>
          <template #label>
            {{ t('alarms.form.point') }}
            <FieldHelp><p>{{ t('alarms.form.pointHelp') }}</p></FieldHelp>
          </template>
          <NSelect v-model:value="pointValue" filterable :options="pointOptions" :disabled="!form.nodeId"
                   :placeholder="form.nodeId && !pointOptions.length ? t('alarms.form.noPoints') : t('alarms.form.pointPlaceholder')" />
        </NFormItem>
        <div class="two">
          <NFormItem>
            <template #label>
              {{ t('alarms.form.kind') }}
              <FieldHelp><p>{{ t('alarms.form.kindHelp') }}</p></FieldHelp>
            </template>
            <NSelect :value="form.kind" :options="kindOptions" @update:value="onKind" />
          </NFormItem>
          <NFormItem :label="t('alarms.form.severity')"><NSelect v-model:value="form.severity" :options="severityOptions" /></NFormItem>
        </div>
        <div v-if="form.kind === 'threshold'" class="three">
          <NFormItem :label="t('alarms.form.operator')"><NSelect v-model:value="form.operator" :options="operatorOptions" /></NFormItem>
          <NFormItem>
            <template #label>
              {{ t('alarms.form.threshold') }}
              <FieldHelp><p>{{ t('alarms.form.thresholdHelp') }}</p></FieldHelp>
            </template>
            <NInputNumber v-model:value="form.threshold" style="width: 100%" />
          </NFormItem>
          <NFormItem v-if="!equality">
            <template #label>
              {{ t('alarms.form.deadband') }}
              <FieldHelp><p>{{ t('alarms.form.deadbandHelp') }}</p></FieldHelp>
            </template>
            <NInputNumber v-model:value="form.deadband" :min="0" style="width: 100%" />
          </NFormItem>
        </div>
        <template v-if="form.kind === 'anomaly'">
          <NAlert type="info" :bordered="false" size="small" style="margin-bottom: 12px">{{ t('alarms.form.anomalyNote') }}</NAlert>
          <div class="two">
            <NFormItem>
              <template #label>
                {{ t('alarms.form.sensitivity') }}
                <FieldHelp><p>{{ t('alarms.form.sensitivityHelp') }}</p></FieldHelp>
              </template>
              <NSelect v-model:value="form.sensitivity" :options="sensitivityOptions" />
            </NFormItem>
            <NFormItem>
              <template #label>
                {{ t('alarms.form.detectors') }}
                <FieldHelp><p>{{ t('alarms.form.detectorsHelp') }}</p></FieldHelp>
              </template>
              <NCheckboxGroup v-model:value="form.detectors">
                <NCheckbox v-for="o in detectorOptions" :key="o.value" :value="o.value" :label="o.label" />
              </NCheckboxGroup>
            </NFormItem>
          </div>
        </template>
        <NFormItem v-if="form.kind === 'rate'" :label="t('alarms.form.rate')">
          <NInputNumber v-model:value="form.ratePerMinute" :min="0" style="width: 100%" />
        </NFormItem>
        <NFormItem v-if="form.kind === 'stale'">
          <template #label>
            {{ t('alarms.form.stale') }}
            <FieldHelp><p>{{ t('alarms.form.staleHelp') }}</p></FieldHelp>
          </template>
          <NInputNumber v-model:value="form.staleSec" :min="5" :max="604800" :precision="0" style="width: 100%" />
        </NFormItem>
        <div class="two">
          <NFormItem v-if="form.kind !== 'stale'">
            <template #label>
              {{ t('alarms.form.delay') }}
              <FieldHelp><p>{{ t('alarms.form.delayHelp') }}</p></FieldHelp>
            </template>
            <NInputNumber v-model:value="form.delaySec" :min="0" :max="86400" :precision="0" style="width: 100%" />
          </NFormItem>
          <NFormItem>
            <template #label>
              {{ t('alarms.form.recovery') }}
              <FieldHelp><p>{{ t('alarms.form.recoveryHelp') }}</p></FieldHelp>
            </template>
            <NInputNumber v-model:value="form.recoverySec" :min="0" :max="86400" :precision="0" style="width: 100%" />
          </NFormItem>
        </div>
        <NFormItem :label="t('alarms.form.enabled')"><NSwitch v-model:value="form.enabled" /></NFormItem>
      </NForm>
      <template #footer>
        <div class="foot">
          <NButton size="small" @click="showRule = false">{{ t('common.cancel') }}</NButton>
          <NButton size="small" type="primary" :loading="savingRule" @click="submitRule">{{ t('alarms.form.submit') }}</NButton>
        </div>
      </template>
    </NModal>

    <!-- 为设备开启异常检测 -->
    <NModal v-model:show="showEnable" preset="card" :title="t('alarms.enable.title')" style="width: 560px">
      <p class="hint" style="margin-bottom: 12px">{{ t('alarms.enable.intro') }}</p>
      <NForm label-placement="top" size="small" @submit.prevent="submitEnable">
        <div class="two">
          <NFormItem :label="t('alarms.form.instance')">
            <NSelect :value="enableForm.instanceId || null" filterable :options="instanceOptions" @update:value="onEnableInstance" />
          </NFormItem>
          <NFormItem :label="t('alarms.form.device')">
            <NSelect v-model:value="enableForm.nodeId" filterable :options="enableDeviceOptions" :disabled="!enableForm.instanceId" :placeholder="t('alarms.form.devicePlaceholder')" />
          </NFormItem>
        </div>
        <div class="two">
          <NFormItem>
            <template #label>
              {{ t('alarms.form.sensitivity') }}
              <FieldHelp><p>{{ t('alarms.form.sensitivityHelp') }}</p></FieldHelp>
            </template>
            <NSelect v-model:value="enableForm.sensitivity" :options="sensitivityOptions" />
          </NFormItem>
          <NFormItem :label="t('alarms.form.severity')"><NSelect v-model:value="enableForm.severity" :options="severityOptions" /></NFormItem>
        </div>
        <NFormItem>
          <template #label>
            {{ t('alarms.form.detectors') }}
            <FieldHelp><p>{{ t('alarms.form.detectorsHelp') }}</p></FieldHelp>
          </template>
          <NCheckboxGroup v-model:value="enableForm.detectors">
            <NCheckbox v-for="o in detectorOptions" :key="o.value" :value="o.value" :label="o.label" />
          </NCheckboxGroup>
        </NFormItem>
      </NForm>
      <template #footer>
        <div class="foot">
          <NButton size="small" @click="showEnable = false">{{ t('common.cancel') }}</NButton>
          <NButton size="small" type="primary" :loading="enabling" @click="submitEnable">{{ t('alarms.enable.submit') }}</NButton>
        </div>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.page { display: flex; flex-direction: column; gap: 18px; }
.bar { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
.bar h2 { margin: 0; font-size: var(--fs-xl); font-weight: 600; }
.bar-side { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.intro { margin: 6px 0 0; color: var(--muted); font-size: var(--fs-sm); max-width: 760px; }
.card { background: var(--surface); border-radius: var(--r); box-shadow: var(--shadow); padding: 18px 20px; }
.ch { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; min-height: 28px; }
.ch-action { margin-left: auto; }
.hint { margin: 0; color: var(--muted); font-size: var(--fs-xs); line-height: 1.6; }
.mono-hint { margin-top: 8px; overflow-wrap: anywhere; }
.table-scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; min-width: 900px; font-size: var(--fs-sm); }
th, td { text-align: left; padding: 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
thead th { font-size: var(--fs-xs); font-weight: 600; color: var(--text-2); white-space: nowrap; }
tr.off td { color: var(--muted); }
.nm { font-weight: 600; }
td small { display: block; margin-top: 4px; font-size: var(--fs-xs); color: var(--muted); }
/* 表格比窗口宽时横向滚动，操作列固定在右侧，不用滚动也能点到 */
.ops { position: sticky; right: 0; z-index: 1; text-align: right; white-space: nowrap; background: var(--surface); box-shadow: -8px 0 8px -8px rgba(0, 0, 0, .18); }
td :deep(.n-tag) { white-space: nowrap; }
.ops :deep(.n-button) { margin-left: 6px; }
.sev { margin-left: 4px; }
.more { display: flex; justify-content: center; margin-top: 14px; }
.hook-status { display: flex; gap: 16px; flex-wrap: wrap; margin: 10px 0 14px; font-size: var(--fs-sm); color: var(--text-2); }
.hook-status .err { color: var(--danger, #d03050); }
.hook-form { max-width: 640px; }
.secret-row { display: flex; gap: 8px; width: 100%; }
.two { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.three { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 12px; }
.foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
@media (max-width: 560px) { .two, .three { grid-template-columns: 1fr; } }
</style>
