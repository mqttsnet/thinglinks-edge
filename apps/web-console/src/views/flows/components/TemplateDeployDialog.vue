<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { NAlert, NButton, NCheckbox, NForm, NFormItem, NInput, NModal, NSelect, NSpace, NTag } from 'naive-ui';
import { can, canOperate } from '../../../api/permissions';
import type { FlowTemplate, Instance } from '../../../api/types';
import { configurableCopy, configurableTemplate, deploymentFeedback, sourceBuiltinId, templateDescription, templateName } from '../template-model';
import { useTemplateDeployment } from '../composables/useTemplateDeployment';
import { useDialogCloseGuard } from '../composables/useDialogCloseGuard';
import TemplateDependencies from './TemplateDependencies.vue';
import TemplateParameters from './TemplateParameters.vue';
import CloudModelAssist from './CloudModelAssist.vue';
import RegisterDevice from './RegisterDevice.vue';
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
import { templateTrialSupported } from '../protocols/shared/sample-model';
import type { SampleProtocol } from '../../../api/types';
import ParameterFields from './ParameterFields.vue';
import { ONBOARDING_STEPS, onboardingEnabled, onboardingFields, onboardingGroups, protocolReaderReady, trialPanelVisible, type OnboardingStep } from '../onboarding-model';
import { t, serverText } from '../../../i18n/index.ts';
const props = defineProps<{ instances: Instance[]; catalogue: FlowTemplate[] }>();
const emit = defineEmits<{ saved: []; deployed: [note: string] }>();
const { target, visible, modalSession, instanceId, mode, configurationSource, parameters, parametersEditable, effectiveParameters, preview, previewing, applying, copying, installing,
  error, configurationIssues, configurationChecking, configurationBlocked, readiness, inventory, readinessError, checkingComponents, copyName, deploymentEligible, canDeploy, canInstall, busy,
  open, checkComponents, checkPreview, deploy, install, copy } = useTemplateDeployment(
  () => emit('saved'), (note) => emit('deployed', note),
);
const cloudModel = useCloudModel(parameters, target, visible);
watch(configurationSource, () => cloudModel.reset(), { flush: 'sync' });
const sourceOptions = computed(() => [
  { label: t('templates.deploy.sourceParameters'), value: 'parameters' },
  { label: t('templates.deploy.sourceSnapshot'), value: 'snapshot' },
]);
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
  return id && ['builtin:tcp','builtin:udp','builtin:http-poll','builtin:http-receive','builtin:mqtt','builtin:opcua','builtin:opcua-controlled','builtin:s7','builtin:mc','builtin:fins','builtin:enip','builtin:snmp','builtin:bacnet','builtin:dlt645','builtin:iec104','builtin:coap','builtin:hj212'].includes(id) ? id : '';
});
const pointSchema = computed(() => formFields.value.find(field => field.key === 'points' && field.type === 'table'));
const selectedInstance = computed(() => props.instances.find(item => item.id === instanceId.value));
const diagnosticActive = ref(false), trialVerified = ref(false);
const formBusy = computed(() => busy.value || diagnosticActive.value);
const sampleProtocol = computed<SampleProtocol | null>(() => sparseModbus.value ? 'modbus-points' : otherProtocol.value === 'builtin:s7' ? 's7' : otherProtocol.value.startsWith('builtin:opcua') ? 'opcua'
  : templateTrialSupported(otherProtocol.value) ? 'template' : null);
const sampleParameters = computed(() => sampleProtocol.value === 'opcua' ? { ...parameters.value, driver: otherProtocol.value === 'builtin:opcua-controlled' ? 'tier0' : 'compat' } : parameters.value);
// 模板试读与部署用同一组组件（如 SNMP 组件），S7 另需 s7 control 节点
const sampleReady = computed(() => readerReady.value && (sampleProtocol.value !== 's7' || Boolean(inventory.value?.ok && inventory.value.modules.some(module => module.types.includes('s7 control')))));
const readerReady = computed(() => protocolReaderReady(target.value, inventory.value));
const closeGuard = useDialogCloseGuard(() => parameters.value, () => modalSession.value.onUpdateShow(false));
function onShow(show: boolean) {
  if (diagnosticActive.value) return;
  if (show) modalSession.value.onUpdateShow(true);
  else closeGuard.requestClose();
}
const feedback = computed(() => preview.value ? deploymentFeedback(preview.value, deploymentEligible.value, applying.value) : null);
const replaceConfirmed = ref(false);
watch([preview, mode, instanceId], () => { replaceConfirmed.value = false; });
const options = computed(() => props.instances.filter((item) => canOperate(item.id)).map((item) => ({
  label: t(item.running ? 'templates.common.instanceOption' : 'templates.common.instanceOptionStopped', { name: item.name, id: item.id }),
  value: item.id, disabled: !item.running,
})));
const readyOptions = computed(() => options.value.some((item) => !item.disabled));
const modes = computed(() => [
  { label: t('templates.deploy.modeAppend'), value: 'append' },
  { label: t('templates.deploy.modeReplace'), value: 'replace' },
]);
function stepLabel(number: number): string {
  const item = ONBOARDING_STEPS.find((entry) => entry.number === number);
  return item ? t(item.label) : '';
}
defineExpose({ open: (template: FlowTemplate) => { open(template); closeGuard.markSaved(); } });
</script>

<template>
  <NModal :key="modalSession.id" :show="visible" :on-update-show="onShow" preset="card" :title="target ? templateName(target) : t('templates.deploy.title')" class="edge-template-deploy-dialog"
    :mask-closable="!formBusy" :close-on-esc="!formBusy" :closable="!formBusy">
    <template v-if="target">
      <p class="description">{{ templateDescription(target) }}</p>
      <nav v-if="wizard" class="wizard-steps" :aria-label="t('templates.deploy.stepsAria')">
        <NButton v-for="item in ONBOARDING_STEPS" :key="item.number" :type="step === item.number ? 'primary' : 'default'"
          :secondary="step !== item.number" :disabled="formBusy" :aria-current="step === item.number ? 'step' : undefined"
          @click="step = item.number">{{ item.number }}. {{ t(item.label) }}</NButton>
      </nav>
      <NForm v-show="!wizard || step === 1 || step === 4" label-placement="top" class="deployment-target">
        <NFormItem v-show="!wizard || step === 1" :label="t('templates.deploy.targetInstance')">
          <NSelect :value="instanceId || null" @update:value="instanceId = $event ?? ''" :options="options" :disabled="formBusy" :placeholder="t('templates.common.selectRunningInstance')" :aria-label="t('templates.deploy.targetInstance')" />
        </NFormItem>
        <NFormItem v-show="!wizard || step === 4" :label="t('templates.deploy.mode')">
          <NSelect v-model:value="mode" :options="modes" :disabled="formBusy" :aria-label="t('templates.deploy.mode')" />
        </NFormItem>
      </NForm>
      <NAlert v-if="!readyOptions" v-show="!wizard || step === 1 || step === 4" type="info" :bordered="false" class="notice">
        {{ t('templates.deploy.noInstances') }}
        <RouterLink v-if="!formBusy" to="/instances" target="_blank">{{ t('templates.deploy.goInstances') }}</RouterLink>
      </NAlert>
      <TemplateDependencies v-if="instanceId" v-show="!wizard || step === 1" :requirements="target.requirements ?? []" :readiness="readiness" :inventory="inventory"
        :loading="checkingComponents" :error="readinessError" :can-install="canInstall" :installing="installing"
        :disabled="formBusy" @install="install" @refresh="checkComponents" />
      <NForm v-if="canChooseSource" label-placement="top">
        <NFormItem :label="t('templates.deploy.copySource')">
          <NSelect v-model:value="configurationSource" :options="sourceOptions" :disabled="formBusy" :aria-label="t('templates.deploy.copySource')" />
        </NFormItem>
      </NForm>
      <NAlert v-if="canChooseSource && configurationSource === 'snapshot'" type="info" :bordered="false" class="notice">
        {{ t('templates.deploy.snapshotNotice') }}
        {{ t('templates.deploy.snapshotEditsKept') }}
        <p v-if="effectiveParameters.nodeId">{{ t('templates.deploy.snapshotDevice', { device: String(effectiveParameters.nodeId) }) }}</p>
      </NAlert>
      <NAlert v-if="snapshotWarnings.length" type="warning" :bordered="false" class="notice" :title="t('templates.deploy.snapshotRiskTitle')">
        {{ t('templates.deploy.snapshotRisk') }}
        <ul class="notes"><li v-for="warning in snapshotWarnings" :key="warning">{{ warning }}</li></ul>
      </NAlert>
      <details v-if="(modbus || sparseModbus || otherProtocol) && target.notes?.length" class="template-notes">
        <summary>{{ t('templates.deploy.notesSummary') }}</summary>
        <NAlert type="info" :bordered="false" class="notice">
          <ul class="notes"><li v-for="note in target.notes" :key="note">{{ serverText(note) }}</li></ul>
        </NAlert>
      </details>
      <NAlert v-else-if="target.notes?.length" type="info" :bordered="false" class="notice">
        <ul class="notes"><li v-for="note in target.notes" :key="note">{{ serverText(note) }}</li></ul>
      </NAlert>
      <TemplateParameters v-if="parametersEditable && target.parameters?.length" :fields="displayFields" :visible-groups="wizard ? onboardingGroups(step) : undefined" :point-hint="wizard && step === 2 ? t('templates.deploy.pointHint') : undefined" v-model:values="parameters" :disabled="formBusy"
        :options-for="cloudModel.optionsFor">
        <template #cloud-assist>
          <RegisterDevice :instance-id="instanceId" :values="parameters" :protocol="target.protocols?.[0] ?? ''" :disabled="formBusy" />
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
      <ProtocolReadPanel v-if="sampleProtocol && parametersEditable" v-show="trialPanelVisible(wizard, step, diagnosticActive)" :protocol="sampleProtocol" :template-id="otherProtocol" :values="sampleParameters" :instance-id="instanceId"
        :can-read="Boolean(instanceId && canOperate(instanceId))" :ready="sampleReady" :disabled="busy || previewing" @active-change="diagnosticActive = $event" @verified-change="trialVerified = $event" />
      <NAlert v-if="!configurable" type="info" :bordered="false" class="notice">
        {{ t(target.derivedFrom ? 'templates.deploy.legacyCopy' : 'templates.deploy.snapshotOnly') }}
        {{ t(target.derivedFrom ? 'templates.deploy.legacyCopyNext' : 'templates.deploy.snapshotOnlyNext') }}
      </NAlert>
      <section v-if="parametersEditable && can('template:manage')" v-show="!wizard || step === 4" class="copy-section">
        <NInput v-model:value="copyName" :placeholder="t('templates.deploy.copyName')" :disabled="formBusy" :input-props="{ 'aria-label': t('templates.deploy.copyNameAria') }" />
        <NButton :loading="copying" :disabled="formBusy || configurationBlocked || !copyName.trim()" @click="copy">{{ t('templates.deploy.saveCopy') }}</NButton>
        <p class="hint">{{ t('templates.deploy.copyHint') }}</p>
      </section>
      <CommandHistory v-if="effectiveParameters.downlinkEnabled === true" v-show="!wizard || step === 3" :instance-id="instanceId"
        :node-id="typeof effectiveParameters.nodeId === 'string' ? effectiveParameters.nodeId : ''" :model="cloudModel.result.value?.model ?? null" />
      <NAlert v-if="error" type="error" :bordered="false" class="notice">{{ error }}</NAlert>
      <div v-if="wizard && step < 4" class="wizard-navigation">
        <NButton v-if="step > 1" :disabled="formBusy" @click="step = (step - 1) as OnboardingStep">{{ t('common.previous') }}</NButton>
        <NButton type="primary" :disabled="formBusy" @click="step = (step + 1) as OnboardingStep">{{ t('templates.deploy.nextStep', { step: stepLabel(step + 1) }) }}</NButton>
      </div>
      <section v-show="!wizard || step === 4">
      <p v-if="wizard" class="hint">{{ t('templates.deploy.summary', {
        instance: selectedInstance?.name || instanceId || t('templates.deploy.notSelected'),
        device: String(parameters.nodeId || t('templates.deploy.notFilled')),
        count: Array.isArray(parameters.points) ? parameters.points.length : 0,
      }) }}</p>
      <NAlert v-if="wizard" :type="trialVerified ? 'success' : 'warning'" :bordered="false" class="notice">
        {{ t(trialVerified ? 'templates.deploy.trialVerified' : 'templates.deploy.trialPending') }}
        {{ t('templates.deploy.observeAfter') }}
      </NAlert>
      <NAlert v-if="configurationBlocked && configurationIssues.length" type="warning" :bordered="false" class="notice"><ul class="notes"><li v-for="issue in configurationIssues" :key="issue">{{ issue }}</li></ul></NAlert>
      <NButton :loading="previewing" :disabled="!instanceId || formBusy || configurationBlocked" @click="checkPreview">{{ t('templates.deploy.checkPreview') }}</NButton>
      <div v-if="preview" class="preview" aria-live="polite">
        <NSpace>
          <NTag size="small">{{ t(mode === 'append' ? 'templates.deploy.tagAppend' : 'templates.deploy.tagReplace') }}</NTag>
          <NTag size="small">{{ t('templates.common.counts', { nodes: preview.nodeCount, tabs: preview.tabCount }) }}</NTag>
        </NSpace>
        <NAlert :type="feedback?.type ?? 'info'" :bordered="false" class="notice">
          {{ applying ? feedback?.text : t('templates.deploy.feedbackNote', { status: feedback?.text ?? '', note: serverText(preview.note) }) }}
          <ul v-if="preview.dependencyIssues?.length" class="notes"><li v-for="issue in preview.dependencyIssues" :key="issue">{{ serverText(issue) }}</li></ul>
          <p v-if="mode === 'append' && preview.mode !== 'append'">{{ t('templates.deploy.appendUnconfirmed') }}</p>
          <p v-if="!preview.compat.checked">{{ t('templates.deploy.compatUnchecked') }}</p>
          <p v-if="preview.compat.missing.length">{{ t('templates.deploy.missingTypes', { types: preview.compat.missing.join(t('common.listSeparator')) }) }}</p>
        </NAlert>
        <NAlert v-if="preview.warnings.length" type="warning" :bordered="false" class="notice">{{ t('templates.deploy.credentialWarning', { warnings: preview.warnings.map(serverText).join(t('templates.common.semicolon')) }) }}</NAlert>
        <NAlert v-if="mode === 'replace'" type="warning" :bordered="false" class="notice">
          {{ t('templates.deploy.replaceWarning') }}
          <NCheckbox v-model:checked="replaceConfirmed" :disabled="formBusy">{{ t('templates.deploy.replaceConfirm') }}</NCheckbox>
        </NAlert>
        <NButton type="primary" :loading="applying" :disabled="formBusy || !canDeploy || (mode === 'replace' && !replaceConfirmed)"
          @click="deploy">{{ t(mode === 'append' ? 'templates.deploy.confirmAppend' : 'templates.deploy.confirmReplace') }}</NButton>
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
.hint { grid-column: 1 / -1; color: var(--text-2); font-size: var(--fs-xs); margin: 0; }
.preview { border-top: 1px solid var(--border); margin-top: 20px; padding-top: 16px; }
@media (max-width: 560px) { .copy-section, .deployment-target { grid-template-columns: 1fr; } }
</style>
