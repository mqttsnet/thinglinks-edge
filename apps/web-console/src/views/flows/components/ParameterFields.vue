<script setup lang="ts">
import { NForm, NFormItem } from 'naive-ui';
import type { TemplateParameter } from '../../../api/types';
import type { ModelOptionResolver } from '../cloud-model';
import ParameterScalar from './ParameterScalar.vue';
import ParameterTable from './ParameterTable.vue';
import FieldHelp from '../../../components/FieldHelp.vue';
import { t } from '../../../i18n/index.ts';
const props = defineProps<{ fields: TemplateParameter[]; values: Record<string, unknown>; disabled?: boolean; optionsFor?: ModelOptionResolver | undefined }>();
const emit = defineEmits<{ 'update:values': [values: Record<string, unknown>] }>();
function update(key: string, value: unknown) { emit('update:values', { ...props.values, [key]: value }); }
</script>

<template>
  <NForm label-placement="top" class="parameter-form">
    <!-- 普通字段的说明收进标签旁的“?”，两列网格里各字段的输入框才能对齐；点表这类整行字段的说明仍直接显示 -->
    <NFormItem v-for="field in fields" :key="field.key" :required="field.required ?? false"
      :class="{ wide: field.type === 'table' }">
      <template #label>
        {{ field.label }}<FieldHelp v-if="field.description && field.type !== 'table'">{{ field.description }}</FieldHelp>
      </template>
      <div class="parameter-input">
        <p v-if="field.disabledReason" class="hint" role="note">{{ field.type === 'boolean' && values[field.key] === true ? t('templates.params.disabledStillOn', { reason: field.disabledReason }) : field.disabledReason }}</p>
        <p v-else-if="field.description && field.type === 'table'" class="hint">{{ field.description }}</p>
        <ParameterTable v-if="field.type === 'table'" :field="field" :value="values[field.key]" :disabled="disabled || Boolean(field.disabledReason)"
          :default-service="typeof values.serviceCode === 'string' ? values.serviceCode : ''"
          :options-for="optionsFor" @update:value="update(field.key, $event)" />
        <ParameterScalar v-else :field="field" :value="values[field.key]" :disabled="disabled"
          :suggestions="optionsFor?.(field.key) ?? []" @update:value="update(field.key, $event)" />
      </div>
    </NFormItem>
  </NForm>
</template>

<style scoped>
.parameter-form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 16px; }
.parameter-input { width: 100%; min-width: 0; }
.wide { grid-column: 1 / -1; }
.hint { color: var(--text-2); font-size: var(--fs-xs); margin: 0 0 8px; overflow-wrap: anywhere; }
@media (max-width: 560px) { .parameter-form { grid-template-columns: 1fr; } }
</style>
