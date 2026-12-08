<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { NAlert, NButton, NSelect, NTable, NTag } from 'naive-ui';
import { api } from '../../../../api/client';
import type { ProtocolReadTask, SampleProtocol } from '../../../../api/types';
import { createProtocolReadSession, type ProtocolReadState } from './sample-session';
import { createSamplePlan, type SamplePlanState } from './sample-plan';
import { protocolSampleRequest, sampleValues, sameSampleRequest } from './sample-model';
import { t, type Key } from '../../../../i18n/index.ts';
const props = defineProps<{ protocol: SampleProtocol; instanceId: string; values: Record<string, unknown>; canRead: boolean; ready: boolean; disabled?: boolean }>();
const emit = defineEmits<{ activeChange: [active: boolean]; verifiedChange: [verified: boolean] }>();
const state = shallowRef<ProtocolReadState>({ task: null, pending: false, error: '' });
const session = createProtocolReadSession({
  start: async (id, connection) => (await api.startProtocolRead(id, props.protocol, connection, AbortSignal.timeout(20000))).task,
  get: async (id, task) => (await api.protocolReadTask(id, task, AbortSignal.timeout(8000))).task,
  list: async id => (await api.protocolReadTasks(id, AbortSignal.timeout(8000))).tasks,
  cancel: async (id, task) => (await api.cancelProtocolRead(id, task, AbortSignal.timeout(15000))).task,
}, next => { state.value = next; });
const task = computed(() => state.value.task), groupKey = ref('');
const planState = shallowRef<SamplePlanState>({ plan: null, pending: false, error: '' });
const planSession = createSamplePlan(async (id, input) => (await api.modbusPointPlan(id, input, AbortSignal.timeout(20000))).plan, next => { planState.value = next; });
const plan = computed(() => planState.value.plan), planning = computed(() => planState.value.pending), planError = computed(() => planState.value.error);
const lastRequest = ref<Record<string, unknown> | null>(null);
const request = computed(() => protocolSampleRequest(props.protocol, props.values));
const pendingCleanup = computed(() => Boolean(task.value && task.value.cleanup !== 'done'));
const active = computed(() => state.value.pending || pendingCleanup.value);
const stale = computed(() => Boolean(task.value && (task.value.protocol !== props.protocol || !lastRequest.value || !sameSampleRequest(props.protocol, lastRequest.value, props.values, groupKey.value))));
const samples = computed(() => task.value?.result?.points && !stale.value ? sampleValues(task.value.result.points, props.values) : []);
const canStart = computed(() => props.canRead && props.ready && !props.disabled && !active.value && !planning.value
  && (props.protocol !== 'modbus-points' || Boolean(plan.value && groupKey.value)));
const groupOptions = computed(() => (plan.value?.groups ?? []).map(group => ({ value: group.id,
  label: t('protocols.readPanel.groupOption', { unitId: group.unitId, fc: group.fc, seconds: group.intervalMs / 1000, blocks: group.blocks.length }) })));
const labels: Record<ProtocolReadTask['state'], Key> = {
  preparing: 'protocols.readState.preparing', connecting: 'protocols.readState.connecting', reading: 'protocols.readState.reading',
  succeeded: 'protocols.readState.succeeded', failed: 'protocols.readState.failed', cancelled: 'protocols.readState.cancelled',
  'cleanup-required': 'protocols.readState.cleanupRequired',
};
const selectedGroup = computed(() => plan.value?.groups.find(group => group.id === groupKey.value));
watch(() => JSON.stringify(request.value), () => { planSession.reset(); groupKey.value = ''; }, { flush: 'sync' });
watch(() => [props.instanceId, props.canRead, props.protocol] as const, ([id, allowed]) => {
  lastRequest.value = null; planSession.reset(); groupKey.value = ''; void session.select(allowed ? id : '');
}, { immediate: true });
watch(active, value => emit('activeChange', value), { immediate: true });
watch([task, stale, samples], () => emit('verifiedChange', Boolean(task.value?.state === 'succeeded' && task.value.cleanup === 'done' && !stale.value && samples.value.length && samples.value.every(sample => !sample.error))), { immediate: true });
onBeforeUnmount(() => { planSession.reset(); session.dispose(); emit('activeChange', false); emit('verifiedChange', false); });
async function inspectPlan() {
  if (props.disabled || active.value || !props.instanceId || planning.value) return;
  const result = await planSession.load(props.instanceId, request.value);
  if (result) groupKey.value = result.groups[0]?.id ?? '';
}
function start() {
  if (!canStart.value) return;
  const connection = protocolSampleRequest(props.protocol, props.values, groupKey.value);
  lastRequest.value = structuredClone(connection); void session.start(connection);
}
</script>
<template>
  <section class="read-panel" :aria-label="t('protocols.readPanel.label')">
    <div class="heading"><h4>{{ t('protocols.readPanel.title') }}</h4><NTag size="small" :bordered="false">{{ t('protocols.readPanel.readOnly') }}</NTag></div>
    <p class="hint">{{ t('protocols.readPanel.intro') }}</p>
    <p v-if="protocol !== 'modbus-points'" class="hint">{{ t('protocols.readPanel.firstTen') }}</p>
    <p v-else class="hint">{{ t('protocols.readPanel.planIntro') }}</p>
    <p v-if="!instanceId" class="hint">{{ t('protocols.readPanel.selectInstance') }}</p><p v-else-if="!canRead" class="hint">{{ t('protocols.readPanel.needPermission') }}</p><p v-else-if="!ready" class="hint">{{ t('protocols.readPanel.needComponents') }}</p>
    <div v-if="protocol === 'modbus-points'" class="plan">
      <NButton size="small" :disabled="disabled || active || !instanceId || !canRead" :loading="planning" @click="inspectPlan">{{ t('protocols.readPanel.generatePlan') }}</NButton>
      <NAlert v-if="planError" type="warning" :bordered="false" class="notice">{{ planError }}</NAlert>
      <template v-if="plan"><p class="hint">{{ t('protocols.readPanel.planSummary', { points: plan.points.length, groups: plan.groups.length }) }}</p>
        <NSelect v-model:value="groupKey" :options="groupOptions" :disabled="disabled || active" :aria-label="t('protocols.readPanel.groupLabel')" />
        <p v-if="selectedGroup" class="hint">{{ t('protocols.readPanel.readRange', { ranges: selectedGroup.blocks.map(block => `${block.address}–${block.address + block.quantity - 1}`).join(t('common.listSeparator')) }) }}</p></template>
    </div>
    <div class="actions"><NButton type="primary" secondary :disabled="!canStart" :loading="state.pending && !task" @click="start">{{ t('protocols.read.readOnce') }}</NButton>
      <NButton :disabled="disabled || state.pending || !instanceId" @click="session.refresh">{{ t('protocols.read.refreshStatus') }}</NButton>
      <NButton v-if="pendingCleanup" :disabled="disabled || state.pending" :loading="state.pending" @click="session.cancel">{{ task?.cleanup === 'failed' ? t('protocols.read.retryCleanup') : t('protocols.read.cancelRead') }}</NButton></div>
    <NAlert v-if="state.error" type="warning" :bordered="false" class="notice">{{ state.error }}</NAlert>
    <NAlert v-if="task" :type="task.state === 'succeeded' ? 'success' : 'warning'" :bordered="false" class="notice" :title="t(labels[task.state])">
      {{ task.protocol }} · {{ task.error?.message || (task.result ? `${task.result.durationMs} ms` : t('protocols.readPanel.waitingResult')) }}
      <p>{{ task.cleanup === 'done' ? t('protocols.read.cleanedUp') : t('protocols.readPanel.cleanupPending') }}</p></NAlert>
    <NAlert v-if="stale" type="warning" :bordered="false" class="notice">{{ t('protocols.readPanel.stale') }}</NAlert>
    <div v-if="samples.length" class="samples" role="region" :aria-label="t('protocols.readPanel.samplesLabel')" tabindex="0"><NTable size="small"><thead><tr><th>{{ t('protocols.readPanel.column.source') }}</th><th>{{ t('protocols.readPanel.column.serviceProperty') }}</th><th>{{ t('protocols.readPanel.column.raw') }}</th><th>{{ t('protocols.common.column.convertedValue') }}</th><th>{{ t('protocols.readPanel.column.quality') }}</th></tr></thead>
      <tbody><tr v-for="(sample, index) in samples" :key="index"><td>{{ sample.source }}</td><td>{{ sample.serviceCode ? `${sample.serviceCode} / ` : '' }}{{ sample.property }}</td><td>{{ sample.raw }}</td><td>{{ sample.error || sample.value }}</td><td>{{ sample.quality }}</td></tr></tbody></NTable></div>
  </section>
</template>
<style scoped>
.read-panel{border:1px solid var(--border);border-radius:var(--rs);padding:12px;margin-top:16px}.heading,.actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}h4{margin:0}.hint{color:var(--text-2);font-size:var(--fs-xs);overflow-wrap:anywhere}.notice{margin-top:12px}.notice p{margin-bottom:0}.plan{margin:12px 0}.samples{overflow:auto;max-height:320px;margin-top:12px}.samples table{min-width:480px}.samples td{overflow-wrap:anywhere}
</style>
