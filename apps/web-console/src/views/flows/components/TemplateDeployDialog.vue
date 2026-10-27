<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { NAlert, NButton, NCheckbox, NForm, NFormItem, NInput, NModal, NSelect, NSpace, NTag } from 'naive-ui';
import { can, canOperate } from '../../../api/permissions';
import type { FlowTemplate, Instance } from '../../../api/types';
import { configurableCopy, configurableTemplate, deploymentFeedback, sourceBuiltinId } from '../template-model';
import { useTemplateDeployment } from '../composables/useTemplateDeployment';
import TemplateDependencies from './TemplateDependencies.vue';
import TemplateParameters from './TemplateParameters.vue';
import CloudModelAssist from './CloudModelAssist.vue';
import CommandHistory from './CommandHistory.vue';
import { useCloudModel } from '../composables/useCloudModel';
import { availabilityFields, unavailableParameterIssues, snapshotControlWarnings } from '../parameter-availability';
import ModbusPointImport from '../protocols/modbus/ModbusPointImport.vue';
import ModbusConnectionGuide from '../protocols/modbus/ModbusConnectionGuide.vue';
import ModbusReadPanel from '../protocols/modbus/ModbusReadPanel.vue';
import ProtocolConnectionGuide from '../protocols/shared/ProtocolConnectionGuide.vue';
import ProtocolPointImport from '../protocols/shared/ProtocolPointImport.vue';
import ModbusPointEditor from '../protocols/modbus/ModbusPointEditor.vue';
import SparsePointImport from '../protocols/modbus/SparsePointImport.vue';
import ProtocolReadPanel from '../protocols/shared/ProtocolReadPanel.vue';
import type { SampleProtocol } from '../../../api/types';
import ParameterFields from './ParameterFields.vue';
import { ONBOARDING_STEPS, onboardingEnabled, onboardingFields, onboardingGroups, protocolReaderReady, trialPanelVisible, type OnboardingStep } from '../onboarding-model';
const props = defineProps<{ instances: Instance[]; catalogue: FlowTemplate[] }>();
const emit = defineEmits<{ saved: []; deployed: [note: string] }>();
const { target, visible, modalSession, instanceId, mode, configurationSource, parameters, parametersEditable, effectiveParameters, preview, previewing, applying, copying, installing,
  error, configurationIssues, configurationChecking, configurationBlocked, readiness, inventory, readinessError, checkingComponents, copyName, deploymentEligible, canDeploy, canInstall, busy,
  open, checkComponents, checkPreview, deploy, install, copy } = useTemplateDeployment(
  () => emit('saved'), (note) => emit('deployed', note),
);
const cloudModel = useCloudModel(parameters, target, visible);
watch(configurationSource, () => cloudModel.reset(), { flush: 'sync' });
const sourceOptions = [
  { label: '按参数重新生成', value: 'parameters' },
  { label: '使用已保存快照', value: 'snapshot' },
];
const canChooseSource = computed(() => Boolean(target.value && configurableCopy(target.value)));
const formFields = computed(() => target.value ? availabilityFields(target.value, props.catalogue) : []);
const snapshotWarnings = computed(() => target.value
  ? snapshotControlWarnings(target.value, props.catalogue, configurationSource.value) : []);
const formIssues = computed(() => [...cloudModel.issues.value, ...unavailableParameterIssues(formFields.value, parameters.value)]);
watch(formIssues, (issues) => { configurationIssues.value = issues; }, { flush: 'sync' });
watch(cloudModel.loading, (loading) => { configurationChecking.value = loading; }, { flush: 'sync' });
const configurable = computed(() => Boolean(target.value && configurableTemplate(target.value)));
const step = ref<OnboardingStep>(1);
const wizard = computed(() => onboardingEnabled(target.value ? sourceBuiltinId(target.value) : undefined, parametersEditable.value));
const displayFields = computed(() => wizard.value ? onboardingFields(formFields.value, step.value) : formFields.value);
const sparseModbus = computed(() => Boolean(target.value && sourceBuiltinId(target.value) === 'builtin:modbus-points'));
watch(modalSession, () => { step.value = 1; });
const modbus = computed(() => Boolean(target.value && sourceBuiltinId(target.value) === 'builtin:modbus-tcp'));
const otherProtocol = computed(() => {
  const id = target.value && sourceBuiltinId(target.value);
  return id && ['builtin:tcp','builtin:udp','builtin:http-poll','builtin:http-receive','builtin:opcua','builtin:opcua-controlled','builtin:s7'].includes(id) ? id : '';
});
const pointSchema = computed(() => formFields.value.find(field => field.key === 'points' && field.type === 'table'));
const selectedInstance = computed(() => props.instances.find(item => item.id === instanceId.value));
const diagnosticActive = ref(false), trialVerified = ref(false);
const formBusy = computed(() => busy.value || diagnosticActive.value);
const sampleProtocol = computed<SampleProtocol | null>(() => sparseModbus.value ? 'modbus-points' : otherProtocol.value === 'builtin:s7' ? 's7' : otherProtocol.value.startsWith('builtin:opcua') ? 'opcua' : null);
const sampleParameters = computed(() => sampleProtocol.value === 'opcua' ? { ...parameters.value, driver: otherProtocol.value === 'builtin:opcua-controlled' ? 'tier0' : 'compat' } : parameters.value);
const sampleReady = computed(() => readerReady.value && (sampleProtocol.value !== 's7' || Boolean(inventory.value?.ok && inventory.value.modules.some(module => module.types.includes('s7 control')))));
const readerReady = computed(() => protocolReaderReady(target.value, inventory.value));
function onShow(show: boolean) { if (!diagnosticActive.value) modalSession.value.onUpdateShow(show); }
const feedback = computed(() => preview.value ? deploymentFeedback(preview.value, deploymentEligible.value, applying.value) : null);
const replaceConfirmed = ref(false);
watch([preview, mode, instanceId], () => { replaceConfirmed.value = false; });
const options = computed(() => props.instances.filter((item) => canOperate(item.id)).map((item) => ({
  label: `${item.name}（${item.id}）${item.running ? '' : ' · 已停止'}`, value: item.id, disabled: !item.running,
})));
const readyOptions = computed(() => options.value.some((item) => !item.disabled));
const modes = [ { label: '新增流程，保留已有流程', value: 'append' }, { label: '替换目标实例全部流程', value: 'replace' } ];
defineExpose({ open: (template: FlowTemplate) => open(template) });
</script>

<template>
  <NModal :key="modalSession.id" :show="visible" :on-update-show="onShow" preset="card" :title="target?.name ?? '配置模板'" class="edge-template-deploy-dialog"
    :mask-closable="!formBusy" :close-on-esc="!formBusy" :closable="!formBusy">
    <template v-if="target">
      <p class="description">{{ target.description }}</p>
      <nav v-if="wizard" class="wizard-steps" aria-label="设备接入步骤">
        <NButton v-for="item in ONBOARDING_STEPS" :key="item.number" :type="step === item.number ? 'primary' : 'default'"
          :secondary="step !== item.number" :disabled="formBusy" :aria-current="step === item.number ? 'step' : undefined"
          @click="step = item.number">{{ item.number }}. {{ item.label }}</NButton>
      </nav>
      <NForm v-show="!wizard || step === 1 || step === 4" label-placement="top" class="deployment-target">
        <NFormItem v-show="!wizard || step === 1" label="目标实例">
          <NSelect :value="instanceId || null" @update:value="instanceId = $event ?? ''" :options="options" :disabled="formBusy" placeholder="选择运行中的实例" aria-label="目标实例" />
        </NFormItem>
        <NFormItem v-show="!wizard || step === 4" label="部署方式">
          <NSelect v-model:value="mode" :options="modes" :disabled="formBusy" aria-label="部署方式" />
        </NFormItem>
      </NForm>
      <NAlert v-if="!readyOptions" v-show="!wizard || step === 1 || step === 4" type="info" :bordered="false" class="notice">
        暂无运行中且有操作权限的实例。可先保存配置副本，准备实例后再部署。
        <RouterLink v-if="!formBusy" to="/instances">前往实例管理</RouterLink>
      </NAlert>
      <TemplateDependencies v-if="instanceId" v-show="!wizard || step === 1" :requirements="target.requirements ?? []" :readiness="readiness" :inventory="inventory"
        :loading="checkingComponents" :error="readinessError" :can-install="canInstall" :installing="installing"
        :disabled="formBusy" @install="install" @refresh="checkComponents" />
      <NForm v-if="canChooseSource" label-placement="top">
        <NFormItem label="副本使用方式">
          <NSelect v-model:value="configurationSource" :options="sourceOptions" :disabled="formBusy" aria-label="副本使用方式" />
        </NFormItem>
      </NForm>
      <NAlert v-if="canChooseSource && configurationSource === 'snapshot'" type="info" :bordered="false" class="notice">
        使用保存时的流程和设备配置。部署前仍检查目标实例组件；下方可继续选择新增或替换流程。
        暂存的参数改动已保留，切回“按参数重新生成”可继续编辑。
        <p v-if="effectiveParameters.nodeId">快照设备：{{ effectiveParameters.nodeId }}</p>
      </NAlert>
      <NAlert v-if="snapshotWarnings.length" type="warning" :bordered="false" class="notice" title="旧快照控制风险">
        快照仍保留保存时的流程。若包含控制节点，请根据当前限制明确关闭控制并重新部署。
        <ul class="notes"><li v-for="warning in snapshotWarnings" :key="warning">{{ warning }}</li></ul>
      </NAlert>
      <details v-if="(modbus || sparseModbus || otherProtocol) && target.notes?.length" class="template-notes">
        <summary>使用说明与能力范围</summary>
        <NAlert type="info" :bordered="false" class="notice">
          <ul class="notes"><li v-for="note in target.notes" :key="note">{{ note }}</li></ul>
        </NAlert>
      </details>
      <NAlert v-else-if="target.notes?.length" type="info" :bordered="false" class="notice">
        <ul class="notes"><li v-for="note in target.notes" :key="note">{{ note }}</li></ul>
      </NAlert>
      <TemplateParameters v-if="parametersEditable && target.parameters?.length" :fields="displayFields" :visible-groups="wizard ? onboardingGroups(step) : undefined" :point-hint="wizard && step === 2 ? '先填写采集地址与换算方式。云端服务和属性在下一步配置，试读无需云端身份。' : undefined" v-model:values="parameters" :disabled="formBusy"
        :options-for="cloudModel.optionsFor">
        <template #cloud-assist>
          <CloudModelAssist :result="cloudModel.result.value" :loading="cloudModel.loading.value" :error="cloudModel.error.value"
            :stale="cloudModel.stale.value" :allowed="cloudModel.allowed.value" :has-identity="cloudModel.hasIdentity.value"
            :disabled="formBusy" :issues="cloudModel.issues.value" @query="cloudModel.query" />
        </template>
        <template #connection-assist>
          <template v-if="modbus">
            <ModbusConnectionGuide :values="parameters" />
          </template>
          <ProtocolConnectionGuide v-else-if="otherProtocol" :source-id="otherProtocol" :values="parameters" :instance="selectedInstance" />
        </template>
        <template #point-assist>
          <SparsePointImport v-if="sparseModbus" v-show="!wizard || step === 2" v-model:values="parameters" :disabled="formBusy" />
          <ModbusPointImport v-else-if="modbus && pointSchema" v-show="!wizard || step === 2" :schema="pointSchema" v-model:values="parameters" :disabled="formBusy" />
          <ProtocolPointImport v-else-if="otherProtocol && pointSchema" v-show="!wizard || step === 2" :schema="pointSchema" v-model:values="parameters" :disabled="formBusy" />
        </template>
        <template #point-fields>
          <ModbusPointEditor v-if="sparseModbus && pointSchema" :field="pointSchema" v-model:values="parameters" :disabled="formBusy"
            :mode="wizard ? (step === 3 ? 'mapping' : 'acquisition') : 'all'" :options-for="cloudModel.optionsFor" />
          <ParameterFields v-else :fields="displayFields.filter(field => field.key === 'points')" v-model:values="parameters" :disabled="formBusy" :options-for="cloudModel.optionsFor" />
        </template>
      </TemplateParameters>
      <ModbusReadPanel v-if="modbus && parametersEditable" v-show="trialPanelVisible(wizard, step, diagnosticActive)" :instance-id="instanceId" v-model:values="parameters"
        :can-read="Boolean(instanceId && canOperate(instanceId))" :ready="readerReady" :disabled="busy || previewing" @active-change="diagnosticActive = $event" @verified-change="trialVerified = $event" />
      <ProtocolReadPanel v-if="sampleProtocol && parametersEditable" v-show="trialPanelVisible(wizard, step, diagnosticActive)" :protocol="sampleProtocol" :values="sampleParameters" :instance-id="instanceId"
        :can-read="Boolean(instanceId && canOperate(instanceId))" :ready="sampleReady" :disabled="busy || previewing" @active-change="diagnosticActive = $event" @verified-change="trialVerified = $event" />
      <NAlert v-if="!configurable" type="info" :bordered="false" class="notice">
        {{ target.derivedFrom ? '这是早期保存的配置副本，未保留设备与点位参数。' : '此模板是已保存的流程快照，未包含可编辑的设备参数。' }}
        可以按原流程部署。{{ target.derivedFrom ? '需要修改设备或点位参数时，请从对应内置模板重新配置。' : '需要修改流程时，请重新导入调整后的流程文件。' }}
      </NAlert>
      <section v-if="parametersEditable && can('template:manage')" v-show="!wizard || step === 4" class="copy-section">
        <NInput v-model:value="copyName" placeholder="副本名称" :disabled="formBusy" :input-props="{ 'aria-label': '配置副本名称' }" />
        <NButton :loading="copying" :disabled="formBusy || configurationBlocked || !copyName.trim()" @click="copy">保存配置副本</NButton>
        <p class="hint">副本保存当前参数生成的流程，可独立修改；不会写入实例。</p>
      </section>
      <CommandHistory v-if="effectiveParameters.downlinkEnabled === true" v-show="!wizard || step === 3" :instance-id="instanceId"
        :node-id="typeof effectiveParameters.nodeId === 'string' ? effectiveParameters.nodeId : ''" :model="cloudModel.result.value?.model ?? null" />
      <NAlert v-if="error" type="error" :bordered="false" class="notice">{{ error }}</NAlert>
      <div v-if="wizard && step < 4" class="wizard-navigation">
        <NButton v-if="step > 1" :disabled="formBusy" @click="step = (step - 1) as OnboardingStep">上一步</NButton>
        <NButton type="primary" :disabled="formBusy" @click="step = (step + 1) as OnboardingStep">下一步：{{ ONBOARDING_STEPS.find(item => item.number === step + 1)?.label }}</NButton>
      </div>
      <section v-show="!wizard || step === 4">
      <p v-if="wizard" class="hint">目标实例：{{ selectedInstance?.name || instanceId || '尚未选择' }} · 子设备：{{ parameters.nodeId || '尚未填写' }} · {{ Array.isArray(parameters.points) ? parameters.points.length : 0 }} 个点位</p>
      <NAlert v-if="wizard" :type="trialVerified ? 'success' : 'warning'" :bordered="false" class="notice">
        {{ trialVerified ? '当前采集配置已完成本次实际试读；结果只覆盖试读采样范围。' : '当前配置尚未完成实际试读，设备通信和数据值仍待验证。可以继续检查配置并部署。' }}
        部署后请在现场设备中观察持续采集结果，并核对云端接收。
      </NAlert>
      <NAlert v-if="configurationBlocked && configurationIssues.length" type="warning" :bordered="false" class="notice"><ul class="notes"><li v-for="issue in configurationIssues" :key="issue">{{ issue }}</li></ul></NAlert>
      <NButton :loading="previewing" :disabled="!instanceId || formBusy || configurationBlocked" @click="checkPreview">检查参数并预览部署</NButton>
      <div v-if="preview" class="preview" aria-live="polite">
        <NSpace>
          <NTag size="small">{{ mode === 'append' ? '新增流程' : '替换全部流程' }}</NTag>
          <NTag size="small">{{ preview.nodeCount }} 个节点 · {{ preview.tabCount }} 张流程图</NTag>
        </NSpace>
        <NAlert :type="feedback?.type ?? 'info'" :bordered="false" class="notice">
          {{ feedback?.text }}<template v-if="!applying">。{{ preview.note }}</template>
          <ul v-if="preview.dependencyIssues?.length" class="notes"><li v-for="issue in preview.dependencyIssues" :key="issue">{{ issue }}</li></ul>
          <p v-if="mode === 'append' && preview.mode !== 'append'">服务端未确认新增模式，请先更新 Manager 后重新预览。</p>
          <p v-if="!preview.compat.checked">未能确认节点清单。内置协议模板需要完成节点检查后才能部署。</p>
          <p v-if="preview.compat.missing.length">缺少节点类型：{{ preview.compat.missing.join('、') }}</p>
        </NAlert>
        <NAlert v-if="preview.warnings.length" type="warning" :bordered="false" class="notice">疑似固定凭据：{{ preview.warnings.join('；') }}</NAlert>
        <NAlert v-if="mode === 'replace'" type="warning" :bordered="false" class="notice">
          替换会移除目标实例现有的全部流程。
          <NCheckbox v-model:checked="replaceConfirmed" :disabled="formBusy">我已确认可以替换该实例的全部流程</NCheckbox>
        </NAlert>
        <NButton type="primary" :loading="applying" :disabled="formBusy || !canDeploy || (mode === 'replace' && !replaceConfirmed)"
          @click="deploy">{{ mode === 'append' ? '确认新增流程' : '确认替换全部流程' }}</NButton>
      </div>
      </section>
    </template>
  </NModal>
</template>

<style scoped>
:global(.edge-template-deploy-dialog) { width: min(880px, calc(100vw - 32px)); }
.wizard-steps { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-bottom: 16px; }
.wizard-navigation { display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px; }
@media(max-width: 560px) { .wizard-steps { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.description { color: var(--text-2); margin: 0 0 16px; }
.deployment-target { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 16px; }
.template-notes { margin: 12px 0; }
.template-notes summary { cursor: pointer; color: var(--text-2); }
.notice { margin: 12px 0; overflow-wrap: anywhere; }
.notes { margin: 0; padding-left: 20px; }
.copy-section { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; padding: 16px 0; margin-bottom: 16px; border-block: 1px solid var(--border); }
.hint { grid-column: 1 / -1; color: var(--text-2); font-size: 12px; margin: 0; }
.preview { border-top: 1px solid var(--border); margin-top: 20px; padding-top: 16px; }
@media (max-width: 560px) { .copy-section, .deployment-target { grid-template-columns: 1fr; } }
</style>
