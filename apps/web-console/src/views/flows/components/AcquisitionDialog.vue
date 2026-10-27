<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { NAlert, NButton, NEmpty, NFormItem, NModal, NSelect, NSpace, NSpin, useMessage } from 'naive-ui';
import { canOperate } from '../../../api/permissions';
import { acquisitionApi, type AcquisitionSummary, type AcquisitionDetail, type AcquisitionPreview, type AcquisitionAction } from '../../../api/acquisition-api';
import { canApplyAcquisition } from '../acquisition-model';
import { createPreviewGate } from '../template-model';
import TemplateParameters from './TemplateParameters.vue';
import CloudModelAssist from './CloudModelAssist.vue';
import { useCloudModel } from '../composables/useCloudModel';
import { sourceBuiltinId } from '../template-model';
import ModbusPointEditor from '../protocols/modbus/ModbusPointEditor.vue';
import SparsePointImport from '../protocols/modbus/SparsePointImport.vue';
import ParameterFields from './ParameterFields.vue';

const emit = defineEmits<{ updated: [] }>();
const message = useMessage();
const visible = ref(false), loading = ref(false), applying = ref(false), checking = ref(false);
const instance = ref(''), nodeId = ref(''), selected = ref(''), error = ref('');
const items = ref<AcquisitionSummary[]>([]), detail = ref<AcquisitionDetail | null>(null);
const values = ref<Record<string, unknown>>({}), preview = ref<AcquisitionPreview | null>(null);
const action = ref<AcquisitionAction>('update');
const template = computed(() => detail.value?.template ?? null);
const sparseModbus = computed(() => template.value && sourceBuiltinId(template.value) === 'builtin:modbus-points');
const pointSchema = computed(() => fields.value.find(field => field.key === 'points' && field.type === 'table'));
const cloudModel = useCloudModel(values, template, visible);
const gate = createPreviewGate(), loadGate = createPreviewGate();
const busy = computed(() => loading.value || checking.value || applying.value);
const fields = computed(() => (template.value?.parameters ?? []).map(field => field.key === 'nodeId'
  ? { ...field, disabledReason: '设备标识固定；更换设备请新增采集。' }
  : field.key === 'downlinkEnabled' ? { ...field, disabledReason: '本入口只维护采集；启用设备控制需另行配置和验证。' } : field));
const allowed = computed(() => canOperate(instance.value) && Boolean(detail.value && !detail.value.conflict)
  && (action.value === 'rollback' ? detail.value!.canRollback : detail.value!.canUpdate));
const eligible = computed(() => allowed.value && !busy.value && canApplyAcquisition(preview.value, selected.value, action.value));
function invalidate() { gate.invalidate(); preview.value = null; checking.value = false; }
watch([values, action, selected], invalidate, { deep: true, flush: 'sync' });
watch(visible, show => { if (!show) { invalidate(); loadGate.invalidate(); } });
const text = (e: unknown) => e instanceof Error ? e.message : '操作失败，请刷新后重试';
async function select(id: string) {
  selected.value = id; detail.value = null; error.value = ''; values.value = {}; cloudModel.reset();
  const ticket = loadGate.begin(); loading.value = true;
  try {
    const result = await acquisitionApi.detail(instance.value, id);
    if (loadGate.current(ticket)) { detail.value = result.acquisition; values.value = structuredClone(result.acquisition.parameters); }
  } catch (e) { if (loadGate.current(ticket)) error.value = text(e); }
  finally { if (loadGate.current(ticket)) loading.value = false; }
}
async function refresh() {
  invalidate(); detail.value = null; selected.value = ''; error.value = ''; items.value = [];
  const ticket = loadGate.begin(); loading.value = true;
  try {
    const result = await acquisitionApi.list(instance.value, nodeId.value);
    if (!loadGate.current(ticket)) return;
    items.value = result.acquisitions;
    if (items.value.length === 1) await select(items.value[0]!.id);
  } catch (e) { if (loadGate.current(ticket)) error.value = text(e); }
  finally { if (loadGate.current(ticket)) loading.value = false; }
}
function open(instanceId: string, device: string) {
  if (applying.value) return;
  instance.value = instanceId; nodeId.value = device; action.value = 'update'; visible.value = true; void refresh();
}
async function check() {
  if (!allowed.value || busy.value || action.value === 'update' && cloudModel.issues.value.length) return;
  const ticket = gate.begin(); checking.value = true; error.value = ''; preview.value = null;
  try {
    const result = await acquisitionApi.preview(instance.value, selected.value, action.value, action.value === 'update' ? values.value : undefined);
    if (gate.current(ticket)) preview.value = result;
  } catch (e) { if (gate.current(ticket)) error.value = text(e); }
  finally { if (gate.current(ticket)) checking.value = false; }
}
async function apply() {
  if (!eligible.value || !preview.value) return;
  applying.value = true; error.value = '';
  try {
    const result = await acquisitionApi.apply(instance.value, selected.value, action.value,
      action.value === 'update' ? values.value : undefined, preview.value.revision);
    message.success(result.note, { duration: 8000 }); emit('updated');
    action.value = 'update';
    await refresh();
  } catch (e) { invalidate(); error.value = text(e); }
  finally { applying.value = false; }
}
defineExpose({ open });
</script>

<template>
  <NModal :show="visible" @update:show="show => { if (!busy) visible = show; }" preset="card"
    :title="`采集配置 · ${nodeId}`" class="acquisition-dialog" :closable="!busy" :mask-closable="!busy" :close-on-esc="!busy">
    <NSpace justify="space-between" align="center"><span class="muted">所属实例：{{ instance }}</span>
      <NButton size="small" :disabled="busy" @click="refresh">重新读取</NButton></NSpace>
    <NAlert v-if="error" type="error" :bordered="false" class="notice">{{ error }}</NAlert>
    <NSpin :show="loading">
      <NEmpty v-if="!loading && !error && !items.length" description="该设备还没有可安全更新的采集档案" class="notice" />
      <NAlert v-if="!loading && !items.length" type="info" :bordered="false" class="notice">
        新版模板部署会自动登记采集档案。旧流程或手工流程不能根据设备名称猜测覆盖范围，请先在编辑器维护；导入的跨实例档案不能直接复用。
      </NAlert>
      <NFormItem v-if="items.length" label="选择要维护的采集流程" class="notice">
        <NSelect :value="selected || null" :options="items.map(item => ({ label: `${item.name} · ${item.id.slice(0, 8)}`, value: item.id }))"
          :disabled="busy" @update:value="select" aria-label="选择采集流程" />
      </NFormItem>
      <template v-if="detail">
        <p class="muted">模板版本 {{ detail.templateRevision }} · 最近配置 {{ new Date(detail.updatedAt).toLocaleString() }}</p>
        <NAlert v-if="detail.conflict" type="warning" :bordered="false" class="notice">{{ detail.conflict }}</NAlert>
        <NAlert v-else-if="!detail.canUpdate" type="warning" :bordered="false" class="notice">来源模板版本已变化或不可用，本次不能隐式升级模板。可在条件满足时恢复上一版。</NAlert>
        <NFormItem label="维护操作"><NSelect v-model:value="action" :disabled="busy" aria-label="采集维护操作" :options="[
          { label: '修改当前采集参数', value: 'update', disabled: !detail.canUpdate },
          { label: '恢复上一版采集配置', value: 'rollback', disabled: !detail.canRollback },
        ]" /></NFormItem>
        <TemplateParameters v-if="action === 'update' && template" :fields="fields" v-model:values="values" :disabled="busy || !allowed" :options-for="cloudModel.optionsFor">
          <template #cloud-assist><CloudModelAssist :result="cloudModel.result.value" :loading="cloudModel.loading.value" :error="cloudModel.error.value"
            :stale="cloudModel.stale.value" :allowed="cloudModel.allowed.value" :has-identity="cloudModel.hasIdentity.value"
            :disabled="busy" :issues="cloudModel.issues.value" @query="cloudModel.query" /></template>
          <template #point-assist><SparsePointImport v-if="sparseModbus" v-model:values="values" :disabled="busy || !allowed" /></template>
          <template #point-fields><ModbusPointEditor v-if="sparseModbus && pointSchema" :field="pointSchema" v-model:values="values" :disabled="busy || !allowed" :options-for="cloudModel.optionsFor" />
            <ParameterFields v-else :fields="fields.filter(field => field.key === 'points')" v-model:values="values" :disabled="busy || !allowed" :options-for="cloudModel.optionsFor" /></template>
        </TemplateParameters>
        <NAlert type="info" :bordered="false" class="notice">只维护选中的采集流程，目标采集会短暂重连。原始采集值和历史记录保留；配置写入成功后仍需观察新数据是否正常。</NAlert>
        <NButton :loading="checking" :disabled="busy || !allowed || cloudModel.loading.value || (action === 'update' && cloudModel.issues.value.length > 0)" @click="check">预览本次变更</NButton>
        <section v-if="preview" class="notice">
          <NAlert :type="preview.deployable ? 'info' : 'error'" :bordered="false">{{ preview.note }}</NAlert>
          <p>目标节点 {{ preview.replacedNodeCount }} → {{ preview.nodeCount }} · 其他节点保留 {{ preview.retainedNodeCount }}</p>
          <p v-if="!preview.changedFields.length" class="muted">参数没有变化。</p>
          <details v-for="change in preview.changedFields" :key="change.field" class="change" open>
            <summary>{{ change.label }}</summary><div class="comparison"><div>修改前<pre>{{ change.before }}</pre></div><div>修改后<pre>{{ change.after }}</pre></div></div>
          </details>
          <NButton type="primary" :loading="applying" :disabled="!eligible" @click="apply">{{ action === 'rollback' ? '确认恢复这一采集' : '确认更新这一采集' }}</NButton>
        </section>
      </template>
    </NSpin>
  </NModal>
</template>

<style scoped>
:global(.acquisition-dialog) { width: min(980px, calc(100vw - 32px)); }
.notice { margin: 16px 0; overflow-wrap: anywhere; }
.muted { color: var(--text-2); }
.change { margin: 12px 0; padding: 12px; border: 1px solid var(--border); border-radius: 8px; }
.change summary { cursor: pointer; font-weight: 600; }
.comparison { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 8px; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 220px; overflow: auto; font-size: 12px; }
@media(max-width:600px) { .comparison { grid-template-columns: 1fr; } }
</style>
