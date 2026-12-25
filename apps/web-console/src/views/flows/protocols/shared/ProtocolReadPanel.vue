<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { NAlert, NButton, NSelect, NTable, NTag } from 'naive-ui';
import { api } from '../../../../api/client';
import type { FieldTagRecord, ProtocolReadTask, SampleProtocol } from '../../../../api/types';
import { createProtocolReadSession, type ProtocolReadState } from './sample-session';
import { createSamplePlan, type SamplePlanState } from './sample-plan';
import { protocolSampleRequest, sampleBatches, samplePoints, sampleValues, templateSampleRequest, templateTrialListens } from './sample-model';
import { createReadAll, type ReadAllProgress } from './read-all';
import { checkPoint, decodeRegisters, registerWords, type Confidence, type PointHint } from './plausibility';
import { t, type Key, serverText } from '../../../../i18n/index.ts';
/** templateId 仅用于 protocol 为 template（原生模板试读）时 */
const props = defineProps<{ protocol: SampleProtocol; instanceId: string; values: Record<string, unknown>; canRead: boolean; ready: boolean; disabled?: boolean; templateId?: string }>();
const emit = defineEmits<{ activeChange: [active: boolean]; verifiedChange: [verified: boolean] }>();
const state = shallowRef<ProtocolReadState>({ task: null, pending: false, error: '' });
const progress = shallowRef<ReadAllProgress>({ running: false, batch: 0, total: 0, retry: 0, points: [], error: '', stopped: false, complete: false, blocks: [] });
// 整张点表拆成多个试读任务依次执行；每个任务仍由单次会话负责部署、轮询和清理
const readAll = createReadAll({
  get protocol() { return props.protocol; },
  start: async request => {
    const before = session.state.task?.id;
    await session.start(request);
    const after = session.state;
    return !after.error && after.task && after.task.id !== before ? after.task : null;
  },
  changed: next => { progress.value = next; },
});
const session = createProtocolReadSession({
  start: async (id, connection) => (await api.startProtocolRead(id, props.protocol, connection, AbortSignal.timeout(20000))).task,
  get: async (id, task) => (await api.protocolReadTask(id, task, AbortSignal.timeout(8000))).task,
  list: async id => (await api.protocolReadTasks(id, AbortSignal.timeout(8000))).tasks,
  cancel: async (id, task) => (await api.cancelProtocolRead(id, task, AbortSignal.timeout(15000))).task,
}, next => { state.value = next; readAll.observe(next.task); });
const task = computed(() => state.value.task), groupKey = ref('');
const planState = shallowRef<SamplePlanState>({ plan: null, pending: false, error: '' });
const planSession = createSamplePlan(async (id, input) => (await api.modbusPointPlan(id, input, AbortSignal.timeout(20000))).plan, next => { planState.value = next; });
const plan = computed(() => planState.value.plan), planning = computed(() => planState.value.pending), planError = computed(() => planState.value.error);
const lastRequest = ref<string | null>(null);
// 不含分组、包含全部点位：采集参数一变，已读结果就标为过期
const templateRequest = () => templateSampleRequest(props.templateId ?? '', props.values);
/** 设备主动发送的模板：试读等设备发来第一条数据，而不是读一次 */
const listens = computed(() => props.protocol === 'template' && templateTrialListens(props.templateId ?? ''));
const request = computed(() => JSON.stringify(props.protocol === 'template' ? templateRequest() : protocolSampleRequest(props.protocol, props.values)));
const batchInfo = computed(() => props.protocol === 'modbus-points' ? null
  : props.protocol === 'template' ? { points: Array.isArray(props.values.points) ? props.values.points.length : 0, batches: 1 }
    : { points: samplePoints(props.protocol, props.values).length, batches: sampleBatches(props.protocol, props.values).length });
const pendingCleanup = computed(() => Boolean(task.value && task.value.cleanup !== 'done'));
const active = computed(() => state.value.pending || pendingCleanup.value || progress.value.running);
const hasResult = computed(() => progress.value.points.length > 0 || Boolean(task.value));
const stale = computed(() => hasResult.value && (!lastRequest.value || lastRequest.value !== request.value || task.value?.protocol !== props.protocol));
const samples = computed(() => progress.value.points.length && !stale.value ? sampleValues(progress.value.points, props.values) : []);
// 现场值：同一设备已在采集的同名属性，用来核对倍率
const liveTags = shallowRef<FieldTagRecord[]>([]);
async function loadReferences() {
  const nodeId = props.values.nodeId, instance = props.instanceId;
  if (!instance || typeof nodeId !== 'string' || !nodeId) { liveTags.value = []; return; }
  try { const tags = (await api.fieldTags(instance, nodeId)).tags; if (instance === props.instanceId) liveTags.value = tags; }
  catch { liveTags.value = []; }
}
const rows = computed(() => samples.value.map(sample => {
  const reference = liveTags.value.find(tag => tag.serviceCode === sample.serviceCode && tag.tagId === sample.property)?.lastValue;
  const words = props.protocol === 'modbus-points' ? registerWords(sample, progress.value.blocks) : null;
  return { ...sample, words, reference, ...checkPoint({ quality: String(sample.quality), error: sample.error, value: sample.value, reference, dataType: String(sample.dataType), words }) };
}));
const summary = computed(() => {
  const counts = { good: 0, bad: 0, unread: 0 };
  for (const point of progress.value.points) if (point.quality === 'good' || point.quality === 'bad' || point.quality === 'unread') counts[point.quality]++;
  return counts;
});
const lowConfidence = computed(() => rows.value.filter(row => row.confidence === 'low').length);
const canStart = computed(() => props.canRead && props.ready && !props.disabled && !active.value && !planning.value
  && (props.protocol === 'modbus-points' ? Boolean(plan.value?.groups.length) : Boolean(batchInfo.value?.points)));
const groupOptions = computed(() => (plan.value?.groups ?? []).map(group => ({ value: group.id,
  label: t('protocols.readPanel.groupOption', { unitId: group.unitId, fc: group.fc, seconds: group.intervalMs / 1000, blocks: group.blocks.length }) })));
const labels: Record<ProtocolReadTask['state'], Key> = {
  preparing: 'protocols.readState.preparing', connecting: 'protocols.readState.connecting', reading: 'protocols.readState.reading',
  succeeded: 'protocols.readState.succeeded', failed: 'protocols.readState.failed', cancelled: 'protocols.readState.cancelled',
  'cleanup-required': 'protocols.readState.cleanupRequired',
};
const confidenceTag: Record<Confidence, 'success' | 'default' | 'warning' | 'error'> = { high: 'success', medium: 'default', low: 'warning', none: 'error' };
const selectedGroup = computed(() => plan.value?.groups.find(group => group.id === groupKey.value));
function hintText(hint: PointHint, words: number[] | null): string {
  const separator = t('common.listSeparator');
  if (hint.kind === 'agrees') return t('protocols.readPanel.hint.agrees');
  if (hint.kind === 'scale') return hint.factor > 1 ? t('protocols.readPanel.hint.scaleUp', { factor: hint.factor }) : t('protocols.readPanel.hint.scaleDown', { factor: Math.round(1 / hint.factor) });
  if (hint.strength === 'weak') return t('protocols.readPanel.hint.byteOrderWeak', { types: hint.suggestions.join(separator), value: String(words ? decodeRegisters(hint.suggestions[0]!, words) : '') });
  return t('protocols.readPanel.hint.byteOrder', { types: hint.suggestions.join(separator) });
}
watch(request, () => { planSession.reset(); groupKey.value = ''; }, { flush: 'sync' });
watch(() => [props.instanceId, props.canRead, props.protocol] as const, ([id, allowed]) => {
  readAll.stop(); lastRequest.value = null; liveTags.value = []; planSession.reset(); groupKey.value = ''; void session.select(allowed ? id : '');
}, { immediate: true });
watch(active, value => emit('activeChange', value), { immediate: true });
// 只有全部批次读完、清理完成、每个点都有读数且换算成功才算已验证；提示不影响验证，由用户判断
watch([progress, stale, rows], () => emit('verifiedChange', Boolean(progress.value.complete && !stale.value && rows.value.length && rows.value.every(row => !row.error))), { immediate: true });
onBeforeUnmount(() => { readAll.stop(); planSession.reset(); session.dispose(); emit('activeChange', false); emit('verifiedChange', false); });
async function inspectPlan() {
  if (props.disabled || active.value || !props.instanceId || planning.value) return;
  const result = await planSession.load(props.instanceId, protocolSampleRequest(props.protocol, props.values));
  if (result) groupKey.value = result.groups[0]?.id ?? '';
}
function run(requests: Record<string, unknown>[]) {
  if (!canStart.value || !requests.length) return;
  lastRequest.value = request.value;
  void loadReferences();
  void readAll.run(requests);
}
function readEverything() {
  run(props.protocol === 'modbus-points'
    ? (plan.value?.groups ?? []).map(group => protocolSampleRequest('modbus-points', props.values, group.id))
    : props.protocol === 'template' ? [templateRequest()]
      : sampleBatches(props.protocol, props.values).map(batch => protocolSampleRequest(props.protocol, props.values, undefined, batch)));
}
function readGroup() { if (groupKey.value) run([protocolSampleRequest('modbus-points', props.values, groupKey.value)]); }
function cancel() { readAll.stop(); void session.cancel(); }
</script>
<template>
  <section class="read-panel" :aria-label="t('protocols.readPanel.label')">
    <div class="heading"><h4>{{ t('protocols.readPanel.title') }}</h4><NTag size="small" :bordered="false">{{ t('protocols.readPanel.readOnly') }}</NTag></div>
    <p v-if="!listens" class="hint">{{ t('protocols.readPanel.intro') }}</p>
    <p v-if="listens" class="hint">{{ t('protocols.readPanel.templateListenIntro', { points: batchInfo?.points ?? 0 }) }}</p>
    <p v-else-if="protocol === 'template'" class="hint">{{ t('protocols.readPanel.templateIntro', { points: batchInfo?.points ?? 0 }) }}</p>
    <p v-else-if="batchInfo" class="hint">{{ t('protocols.readPanel.allPoints', batchInfo) }}</p>
    <p v-else class="hint">{{ t('protocols.readPanel.planIntro') }}</p>
    <p v-if="!instanceId" class="hint">{{ t('protocols.readPanel.selectInstance') }}</p><p v-else-if="!canRead" class="hint">{{ t('protocols.readPanel.needPermission') }}</p><p v-else-if="!ready" class="hint">{{ t('protocols.readPanel.needComponents') }}</p>
    <div v-if="protocol === 'modbus-points'" class="plan">
      <NButton size="small" :disabled="disabled || active || !instanceId || !canRead" :loading="planning" @click="inspectPlan">{{ t('protocols.readPanel.generatePlan') }}</NButton>
      <NAlert v-if="planError" type="warning" :bordered="false" class="notice">{{ planError }}</NAlert>
      <template v-if="plan"><p class="hint">{{ t('protocols.readPanel.planSummary', { points: plan.points.length, groups: plan.groups.length }) }}</p>
        <NSelect v-model:value="groupKey" :options="groupOptions" :disabled="disabled || active" :aria-label="t('protocols.readPanel.groupLabel')" />
        <p v-if="selectedGroup" class="hint">{{ t('protocols.readPanel.readRange', { ranges: selectedGroup.blocks.map(block => `${block.address}–${block.address + block.quantity - 1}`).join(t('common.listSeparator')) }) }}</p></template>
    </div>
    <div class="actions">
      <template v-if="protocol === 'modbus-points'">
        <NButton type="primary" secondary :disabled="!canStart || !groupKey" @click="readGroup">{{ t('protocols.readPanel.readSelectedGroup') }}</NButton>
        <NButton :disabled="!canStart" @click="readEverything">{{ t('protocols.readPanel.readAllGroups') }}</NButton>
      </template>
      <NButton v-else type="primary" secondary :disabled="!canStart" :loading="progress.running && !task" @click="readEverything">{{ t(listens ? 'protocols.readPanel.listenOnce' : 'protocols.readPanel.readAll') }}</NButton>
      <NButton :disabled="disabled || state.pending || !instanceId" @click="session.refresh">{{ t('protocols.read.refreshStatus') }}</NButton>
      <NButton v-if="progress.running || pendingCleanup" :disabled="disabled || state.pending" :loading="state.pending" @click="cancel">{{ task?.cleanup === 'failed' ? t('protocols.read.retryCleanup') : progress.running ? t('protocols.readPanel.stop') : t('protocols.read.cancelRead') }}</NButton>
    </div>
    <p v-if="progress.running" class="hint" role="status">{{ t(progress.retry ? 'protocols.readPanel.retrying' : 'protocols.readPanel.progress', { batch: progress.batch, total: progress.total, retry: progress.retry }) }}</p>
    <NAlert v-if="state.error" type="warning" :bordered="false" class="notice">{{ state.error }}</NAlert>
    <NAlert v-if="progress.error" type="warning" :bordered="false" class="notice">{{ progress.error }}</NAlert>
    <NAlert v-if="progress.stopped" type="info" :bordered="false" class="notice">{{ t('protocols.readPanel.stopped') }}</NAlert>
    <NAlert v-if="task" :type="task.state === 'succeeded' ? 'success' : 'warning'" :bordered="false" class="notice" :title="t(labels[task.state])">
      {{ task.protocol }} · {{ serverText(task.error?.message) || (task.result ? `${task.result.durationMs} ms` : t(listens ? 'protocols.readPanel.waitingDevice' : 'protocols.readPanel.waitingResult')) }}
      <p>{{ task.cleanup === 'done' ? t('protocols.read.cleanedUp') : t('protocols.readPanel.cleanupPending') }}</p></NAlert>
    <NAlert v-if="stale" type="warning" :bordered="false" class="notice">{{ t('protocols.readPanel.stale') }}</NAlert>
    <template v-if="rows.length">
      <p class="hint">{{ t('protocols.readPanel.summary', summary) }}</p>
      <NAlert v-if="lowConfidence" type="warning" :bordered="false" class="notice">{{ t('protocols.readPanel.lowConfidence', { count: lowConfidence }) }}</NAlert>
      <div class="samples" role="region" :aria-label="t('protocols.readPanel.samplesLabel')" tabindex="0"><NTable size="small"><thead><tr>
        <th>{{ t('protocols.readPanel.column.source') }}</th><th>{{ t('protocols.readPanel.column.serviceProperty') }}</th><th>{{ t('protocols.readPanel.column.raw') }}</th>
        <th>{{ t('protocols.common.column.convertedValue') }}</th><th>{{ t('protocols.readPanel.column.check') }}</th><th>{{ t('protocols.readPanel.column.confidence') }}</th></tr></thead>
        <tbody><tr v-for="(row, index) in rows" :key="index">
          <td>{{ row.source }}</td><td>{{ row.serviceCode ? `${row.serviceCode} / ` : '' }}{{ row.property }}</td><td>{{ row.raw ?? '—' }}</td>
          <td :class="{ problem: row.error }">{{ serverText(row.error) || row.value }}</td>
          <td><span v-for="(hint, hintIndex) in row.hints" :key="hintIndex" class="check" :class="{ problem: hint.kind !== 'agrees' }">{{ hintText(hint, row.words) }}</span></td>
          <td><NTag size="small" :bordered="false" :type="confidenceTag[row.confidence]">{{ t(`protocols.readPanel.confidence.${row.confidence}`) }}</NTag></td>
        </tr></tbody></NTable></div>
      <p class="hint">{{ t('protocols.readPanel.referenceNote') }}</p>
    </template>
  </section>
</template>
<style scoped>
.read-panel{border:1px solid var(--border);border-radius:var(--rs);padding:12px;margin-top:16px}.heading,.actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}h4{margin:0}.hint{color:var(--text-2);font-size:var(--fs-xs);overflow-wrap:anywhere}.notice{margin-top:12px}.notice p{margin-bottom:0}.plan{margin:12px 0}.samples{overflow:auto;max-height:360px;margin-top:12px}.samples table{min-width:640px}.samples td{overflow-wrap:anywhere}.check{display:block}.problem{color:var(--warning-color, #b45309)}
</style>
