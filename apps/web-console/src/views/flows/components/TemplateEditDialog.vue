<script setup lang="ts">
import { computed } from 'vue';
import { NAlert, NButton, NForm, NFormItem, NInput, NModal, NSelect } from 'naive-ui';
import type { FlowTemplate, Instance } from '../../../api/types';
import { categoryOptions } from '../template-model';
import { useTemplateEditor } from '../composables/useTemplateEditor';
import { t } from '../../../i18n/index.ts';
const props = defineProps<{ instances: Instance[]; protocols: { label: string; value: string }[] }>();
const emit = defineEmits<{ saved: [] }>();
const { visible, busy, error, fileError, fileName, targetId, fromKind, form, canSave, open, pickFile, save } = useTemplateEditor(() => emit('saved'));
const sources = computed(() => [
  { label: t('templates.editor.fromInstance'), value: 'instance' },
  { label: t('templates.editor.fromFile'), value: 'file' },
]);
const categories = computed(() => categoryOptions());
const instanceOptions = computed(() => props.instances.map((item) => ({
  label: t(item.running ? 'templates.common.instanceOption' : 'templates.common.instanceOptionStopped', { name: item.name, id: item.id }),
  value: item.id, disabled: !item.running,
})));
defineExpose({ open: (template?: FlowTemplate) => open(template) });
</script>

<template>
  <NModal v-model:show="visible" preset="card" :title="t(targetId ? 'templates.editor.editTitle' : 'templates.editor.createTitle')" class="edge-template-edit-dialog"
    :mask-closable="!busy" :close-on-esc="!busy" :closable="!busy">
    <NForm label-placement="top" :disabled="busy">
      <NFormItem :label="t('templates.editor.name')" required><NInput v-model:value="form.name" :maxlength="128" :input-props="{ 'aria-label': t('templates.editor.name') }" /></NFormItem>
      <NFormItem :label="t('templates.editor.description')"><NInput v-model:value="form.description" type="textarea" :input-props="{ 'aria-label': t('templates.editor.descriptionAria') }" /></NFormItem>
      <div class="metadata-grid">
        <NFormItem :label="t('templates.editor.category')"><NSelect v-model:value="form.category" :options="categories" :aria-label="t('templates.editor.categoryAria')" /></NFormItem>
        <NFormItem :label="t('templates.editor.protocols')"><NSelect v-model:value="form.protocols" :options="protocols" multiple filterable tag
          :placeholder="t('templates.editor.protocolsPlaceholder')" :aria-label="t('templates.editor.protocols')" /></NFormItem>
      </div>
      <template v-if="!targetId">
        <NFormItem :label="t('templates.editor.source')"><NSelect v-model:value="fromKind" :options="sources" :aria-label="t('templates.editor.source')" /></NFormItem>
        <NFormItem v-if="fromKind === 'instance'" :label="t('templates.editor.sourceInstance')" required>
          <NSelect :value="form.instanceId || null" @update:value="form.instanceId = $event ?? ''" :options="instanceOptions" :placeholder="t('templates.common.selectRunningInstance')" :aria-label="t('templates.editor.sourceInstance')" />
        </NFormItem>
        <NFormItem v-else :label="t('templates.editor.flowFile')" required>
          <div>
            <input type="file" accept=".json,application/json" :disabled="busy" :aria-label="t('templates.editor.flowFile')" @change="pickFile">
            <p v-if="fileName" class="hint">{{ fileName }}</p>
            <NAlert v-if="fileError" type="error" :bordered="false">{{ fileError }}</NAlert>
          </div>
        </NFormItem>
        <p class="hint">{{ t('templates.editor.exportHint') }}</p>
      </template>
    </NForm>
    <NAlert v-if="error" type="error" :bordered="false" class="error">{{ error }}</NAlert>
    <template #footer><NButton type="primary" :loading="busy" :disabled="!canSave" @click="save">{{ t('templates.editor.save') }}</NButton></template>
  </NModal>
</template>

<style scoped>
:global(.edge-template-edit-dialog) { width: min(640px, calc(100vw - 32px)); }
.metadata-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
.hint { color: var(--text-2); font-size: var(--fs-xs); overflow-wrap: anywhere; }
.error { margin-top: 12px; }
input[type=file] { width: 100%; }
@media (max-width: 560px) { .metadata-grid { grid-template-columns: 1fr; gap: 0; } }
</style>
