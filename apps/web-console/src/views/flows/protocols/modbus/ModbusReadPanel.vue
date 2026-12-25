<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, watch, ref } from 'vue';
import { NAlert, NButton, NTable, NTag, NPagination } from 'naive-ui';
import { api } from '../../../../api/client';
import type { ProtocolDiagnosticTask } from '../../../../api/types';
import { createModbusReadSession, diagnosticRunning, type ModbusReadState } from './read-session';
import { modbusReadConnection, previewRegisterPoints, sameReadConnection } from './read-model';

import { paginateRows } from '../../components/table-pagination';
import { MODBUS_READ_BATCH_SIZE } from './read-limits';
import { t, type Key, serverText } from '../../../../i18n/index.ts';

const props = defineProps<{ instanceId: string; values: Record<string, unknown>; canRead: boolean; ready: boolean; disabled?: boolean }>();
const emit = defineEmits<{ activeChange: [active: boolean]; verifiedChange: [verified: boolean]; 'update:values': [values: Record<string, unknown>] }>();
const state = shallowRef<ModbusReadState>({ task: null, pending: false, error: '' });
const session = createModbusReadSession({
  start: async (id, connection) => (await api.startModbusDiagnostic(id, connection, AbortSignal.timeout(20000))).task,
  get: async (id, task) => (await api.protocolReadTask(id, task, AbortSignal.timeout(8000))).task,
  list: async id => (await api.protocolReadTasks(id, AbortSignal.timeout(8000))).tasks,
  cancel: async (id, task) => (await api.cancelProtocolRead(id, task, AbortSignal.timeout(15000))).task,
}, value => { state.value = value; });
const configuration = computed(() => modbusReadConnection(props.values));
const activeTask = computed(() => state.value.task);
const task = computed(() => activeTask.value?.protocol === 'modbus-tcp' ? activeTask.value as ProtocolDiagnosticTask : null);
const pendingCleanup = computed(() => Boolean(activeTask.value && activeTask.value.cleanup !== 'done'));
const reading = computed(() => state.value.pending || diagnosticRunning(activeTask.value));
const stale = computed(() => Boolean(task.value && !sameReadConnection({ ...task.value.connection }, props.values)));
const mapped = computed(() => task.value?.result && !stale.value ? previewRegisterPoints(task.value.result.registers, props.values.points,
  typeof props.values.serviceCode === 'string' ? props.values.serviceCode : '') : []);
const registerPage = ref(1), pointPage = ref(1);
const visibleRegisters = computed(() => paginateRows(task.value?.result?.registers ?? [], registerPage.value));
const visiblePoints = computed(() => paginateRows(mapped.value, pointPage.value));
const batchCount = computed(() => Math.ceil((configuration.value.connection?.quantity ?? 0) / MODBUS_READ_BATCH_SIZE));
watch(() => task.value?.id, () => { registerPage.value = 1; pointPage.value = 1; });
watch(() => mapped.value.length, () => { pointPage.value = visiblePoints.value.page; });
const canStart = computed(() => props.canRead && props.ready && Boolean(configuration.value.connection)
  && !props.disabled && !reading.value && !pendingCleanup.value);
const labels: Record<ProtocolDiagnosticTask['state'], Key> = {
  preparing: 'protocols.readState.preparing', connecting: 'protocols.readState.connecting', reading: 'protocols.readState.reading',
  succeeded: 'protocols.readState.succeeded', failed: 'protocols.readState.failed', cancelled: 'protocols.readState.cancelled',
  'cleanup-required': 'protocols.readState.cleanupRequired',
};
watch(() => [props.instanceId, props.canRead] as const, ([id, allowed]) => { void session.select(allowed ? id : ''); }, { immediate: true });
watch([reading, pendingCleanup], () => emit('activeChange', reading.value || pendingCleanup.value), { immediate: true });
watch([task, stale, mapped], () => emit('verifiedChange', Boolean(task.value?.state === 'succeeded' && task.value.cleanup === 'done' && !stale.value && mapped.value.every(point => !point.error))), { immediate: true });
onBeforeUnmount(() => { session.dispose(); emit('activeChange', false); emit('verifiedChange', false); });
function start() { if (canStart.value && configuration.value.connection) void session.start(configuration.value.connection); }
function reuseConnection() {
  if (task.value && !props.disabled && task.value.cleanup === 'done') emit('update:values', { ...props.values, ...task.value.connection });
}
</script>

<template>
  <section class="read-panel" :aria-label="t('protocols.modbus.read.label')">
    <div class="read-heading"><h4>{{ t('protocols.modbus.read.title') }}</h4><NTag size="small" :bordered="false">{{ t('protocols.modbus.read.tag') }}</NTag></div>
    <p class="hint">{{ t('protocols.modbus.read.intro') }}</p>
    <p v-if="batchCount > 1" class="hint">{{ t('protocols.modbus.read.batches', { batches: batchCount, size: MODBUS_READ_BATCH_SIZE }) }}</p>
    <p class="hint">{{ t('protocols.modbus.read.extraConnection') }}</p>
    <p v-if="!instanceId" class="hint">{{ t('protocols.modbus.read.selectInstance') }}</p>
    <p v-else-if="!canRead" class="hint">{{ t('protocols.modbus.read.needPermission') }}</p>
    <p v-else-if="!ready" class="hint">{{ t('protocols.modbus.read.needComponents') }}</p>
    <p v-else-if="configuration.issues.length" class="hint">{{ configuration.issues.join(t('protocols.common.issueSeparator')) }}</p>
    <div class="actions">
      <NButton type="primary" secondary :disabled="!canStart" :loading="state.pending && !task" @click="start">{{ t('protocols.read.readOnce') }}</NButton>
      <NButton v-if="instanceId && canRead" :disabled="state.pending || disabled" @click="session.refresh">{{ t('protocols.read.refreshStatus') }}</NButton>
      <NButton v-if="pendingCleanup" :loading="state.pending" :disabled="state.pending || disabled" @click="session.cancel">
        {{ activeTask?.cleanup === 'failed' ? t('protocols.read.retryCleanup') : t('protocols.read.cancelRead') }}
      </NButton>
    </div>
    <NAlert v-if="state.error" type="warning" :bordered="false" class="notice">{{ state.error }}</NAlert>
    <NAlert v-if="activeTask && !task" :type="activeTask.cleanup === 'done' ? 'info' : 'warning'" :bordered="false" class="notice"
      :title="activeTask.cleanup === 'done' ? t('protocols.modbus.read.otherDoneTitle') : t('protocols.modbus.read.otherPendingTitle')">
      {{ t(activeTask.cleanup === 'done' ? 'protocols.modbus.read.otherDone' : 'protocols.modbus.read.otherPending', { protocol: activeTask.protocol, state: t(labels[activeTask.state]) }) }}
      <p v-if="activeTask.error">{{ serverText(activeTask.error.message) }}</p>
    </NAlert>
    <template v-if="task">
      <NAlert :type="task.state === 'succeeded' ? 'success' : task.state === 'failed' || task.state === 'cleanup-required' ? 'warning' : 'info'"
        :bordered="false" class="notice" :title="t(labels[task.state])" aria-live="polite">
        {{ t('protocols.modbus.read.taskSummary', { host: task.connection.host, port: task.connection.port, unitId: task.connection.unitId, start: task.connection.address, end: task.connection.address + task.connection.quantity - 1 }) }}
        <p v-if="task.error">{{ serverText(task.error.message) }}</p>
        <p v-if="task.cleanup === 'failed'">{{ t('protocols.modbus.read.cleanupFailed') }}</p>
        <p v-else-if="task.cleanup === 'done'">{{ t('protocols.read.cleanedUp') }}</p>
      </NAlert>
      <NAlert v-if="stale" type="warning" :bordered="false" class="notice">
        {{ t('protocols.modbus.read.stale') }}
        <NButton v-if="task.cleanup === 'done'" size="small" text :disabled="disabled" @click="reuseConnection">{{ t('protocols.modbus.read.reuse') }}</NButton>
      </NAlert>
      <template v-if="task.result">
        <p class="result-heading">{{ t('protocols.modbus.read.resultHeading', { count: task.result.registers.length, ms: task.result.durationMs }) }}</p>
        <div class="sample-table" role="region" :aria-label="t('protocols.modbus.read.registersLabel')" tabindex="0">
          <NTable size="small"><thead><tr><th>{{ t('protocols.common.column.protocolAddress') }}</th><th>{{ t('protocols.modbus.read.column.rawRegister') }}</th><th>{{ t('protocols.modbus.read.column.hex') }}</th></tr></thead>
            <tbody><tr v-for="{ value, index } in visibleRegisters.items" :key="index"><td>{{ task.connection.address + index }}</td><td>{{ value }}</td><td>{{ value.toString(16).toUpperCase().padStart(4, '0') }}</td></tr></tbody>
          </NTable>
        </div>
        <div v-if="visibleRegisters.pageCount > 1" class="pagination">
          <span class="hint">{{ t('protocols.modbus.read.registersRange', { start: visibleRegisters.start + 1, end: visibleRegisters.end, total: task.result.registers.length }) }}</span>
          <NPagination v-model:page="registerPage" :page-count="visibleRegisters.pageCount" :page-slot="5" size="small" :aria-label="t('protocols.modbus.read.registersPagination')" />
        </div>
        <div v-if="mapped.length" class="sample-table" role="region" :aria-label="t('protocols.modbus.read.pointsLabel')" tabindex="0">
          <NTable size="small"><thead><tr><th>{{ t('protocols.common.column.propertyCode') }}</th><th>{{ t('protocols.modbus.read.column.decoded') }}</th><th>{{ t('protocols.common.column.convertedValue') }}</th></tr></thead>
            <tbody><tr v-for="{ value: row, index } in visiblePoints.items" :key="index"><td>{{ row.serviceCode ? `${row.serviceCode} / ` : '' }}{{ row.property }}</td><td>{{ row.raw ?? '—' }}</td><td>{{ serverText(row.error) || row.value }}</td></tr></tbody>
          </NTable>
        </div>
        <div v-if="visiblePoints.pageCount > 1" class="pagination">
          <span class="hint">{{ t('protocols.modbus.read.pointsRange', { start: visiblePoints.start + 1, end: visiblePoints.end, total: mapped.length }) }}</span>
          <NPagination v-model:page="pointPage" :page-count="visiblePoints.pageCount" :page-slot="5" size="small" :aria-label="t('protocols.modbus.read.pointsPagination')" />
        </div>
        <p class="hint">{{ t('protocols.modbus.read.footer') }}</p>
      </template>
    </template>
  </section>
</template>

<style scoped>
.read-panel { margin: 12px 0 0; padding: 12px; border: 1px solid var(--border); border-radius: var(--rs); }
.read-heading, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
h4 { margin: 0; font-size: var(--fs-md); }
.hint { color: var(--text-2); font-size: var(--fs-xs); margin: 8px 0 12px; overflow-wrap: anywhere; }
.notice { margin-top: 12px; }
.notice p { margin: 8px 0 0; }
.result-heading { font-weight: 600; margin: 16px 0 8px; }
.sample-table { max-height: 240px; overflow: auto; margin-top: 12px; }
.sample-table table { min-width: 360px; }
.pagination { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin: 8px 0; }
.sample-table td { overflow-wrap: anywhere; }
</style>
