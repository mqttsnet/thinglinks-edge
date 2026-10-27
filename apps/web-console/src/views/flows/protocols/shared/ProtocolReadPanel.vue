<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { NAlert, NButton, NSelect, NTable, NTag } from 'naive-ui';
import { api } from '../../../../api/client';
import type { SampleProtocol } from '../../../../api/types';
import { createProtocolReadSession, type ProtocolReadState } from './sample-session';
import { createSamplePlan, type SamplePlanState } from './sample-plan';
import { protocolSampleRequest, sampleValues, sameSampleRequest } from './sample-model';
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
  label: `站号 ${group.unitId} · FC${group.fc} · ${group.intervalMs / 1000} 秒 · ${group.blocks.length} 段读取` })));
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
const labels = { preparing: '准备试读', connecting: '等待设备连接', reading: '读取与清理中', succeeded: '试读成功', failed: '试读失败', cancelled: '试读已取消', 'cleanup-required': '需要清理临时连接' };
</script>
<template>
  <section class="read-panel" aria-label="协议单次试读">
    <div class="heading"><h4>实际试读与换算</h4><NTag size="small" :bordered="false">只读</NTag></div>
    <p class="hint">所选 Node-RED 实例连接设备并读取，任务结束后清理临时连接。试读不要求云端身份，也不会向设备写入。</p>
    <p v-if="protocol !== 'modbus-points'" class="hint">本次读取前 10 个不同采集地址；同一地址的多服务映射共用原始样本，分别换算。更多地址请调整顺序后分次核对。</p>
    <p v-else class="hint">按站号、功能码、周期生成读取计划。每次试读一个组，分段依次读取；各段不是设备同一时刻的原子快照。</p>
    <p v-if="!instanceId" class="hint">请先选择运行中的实例。</p><p v-else-if="!canRead" class="hint">需要当前实例的操作权限才能试读。</p><p v-else-if="!ready" class="hint">请先准备并检查对应协议组件；S7 还需要 s7 control 节点。</p>
    <div v-if="protocol === 'modbus-points'" class="plan">
      <NButton size="small" :disabled="disabled || active || !instanceId || !canRead" :loading="planning" @click="inspectPlan">生成读取计划</NButton>
      <NAlert v-if="planError" type="warning" :bordered="false" class="notice">{{ planError }}</NAlert>
      <template v-if="plan"><p class="hint">{{ plan.points.length }} 个点位 · {{ plan.groups.length }} 个采集组</p>
        <NSelect v-model:value="groupKey" :options="groupOptions" :disabled="disabled || active" aria-label="选择试读采集组" />
        <p v-if="selectedGroup" class="hint">读取范围：{{ selectedGroup.blocks.map(block => `${block.address}–${block.address + block.quantity - 1}`).join('、') }}</p></template>
    </div>
    <div class="actions"><NButton type="primary" secondary :disabled="!canStart" :loading="state.pending && !task" @click="start">试读一次</NButton>
      <NButton :disabled="disabled || state.pending || !instanceId" @click="session.refresh">刷新试读状态</NButton>
      <NButton v-if="pendingCleanup" :disabled="disabled || state.pending" :loading="state.pending" @click="session.cancel">{{ task?.cleanup === 'failed' ? '重试清理' : '取消试读' }}</NButton></div>
    <NAlert v-if="state.error" type="warning" :bordered="false" class="notice">{{ state.error }}</NAlert>
    <NAlert v-if="task" :type="task.state === 'succeeded' ? 'success' : 'warning'" :bordered="false" class="notice" :title="labels[task.state]">
      {{ task.protocol }} · {{ task.error?.message || (task.result ? `${task.result.durationMs} ms` : '等待任务结果') }}
      <p>{{ task.cleanup === 'done' ? '临时连接已清理。' : '临时连接尚未确认清理，完成清理后才可离开或部署。' }}</p></NAlert>
    <NAlert v-if="stale" type="warning" :bordered="false" class="notice">这是其他配置或上次会话的试读结果。请按当前实例和采集参数重新试读。</NAlert>
    <div v-if="samples.length" class="samples" role="region" aria-label="真实采样与换算结果" tabindex="0"><NTable size="small"><thead><tr><th>采集地址</th><th>服务 / 属性</th><th>原始值</th><th>换算结果</th><th>质量</th></tr></thead>
      <tbody><tr v-for="(sample, index) in samples" :key="index"><td>{{ sample.source }}</td><td>{{ sample.serviceCode ? `${sample.serviceCode} / ` : '' }}{{ sample.property }}</td><td>{{ sample.raw }}</td><td>{{ sample.error || sample.value }}</td><td>{{ sample.quality }}</td></tr></tbody></NTable></div>
  </section>
</template>
<style scoped>
.read-panel{border:1px solid var(--border);border-radius:var(--rs);padding:12px;margin-top:16px}.heading,.actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}h4{margin:0}.hint{color:var(--text-2);font-size:12px;overflow-wrap:anywhere}.notice{margin-top:12px}.notice p{margin-bottom:0}.plan{margin:12px 0}.samples{overflow:auto;max-height:320px;margin-top:12px}.samples table{min-width:480px}.samples td{overflow-wrap:anywhere}
</style>
