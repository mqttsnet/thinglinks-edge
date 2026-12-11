<script setup lang="ts">
import { computed } from 'vue';
import { NCollapse, NCollapseItem } from 'naive-ui';
import type { TemplateParameter } from '../../../api/types';
import type { ModelOptionResolver } from '../cloud-model';
import { parameterGroups } from '../cloud-model';
import ParameterFields from './ParameterFields.vue';
import { t } from '../../../i18n/index.ts';
const props = defineProps<{ fields: TemplateParameter[]; values: Record<string, unknown>; disabled?: boolean; optionsFor?: ModelOptionResolver | undefined; visibleGroups?: string[] | undefined; pointHint?: string | undefined }>();
const emit = defineEmits<{ 'update:values': [values: Record<string, unknown>] }>();
const groups = computed(() => parameterGroups(props.fields, props.values));
</script>

<template>
  <template v-for="group in groups" :key="group.id">
    <NCollapse v-if="group.id === 'advanced'" v-show="!visibleGroups || visibleGroups.includes(group.id)" class="advanced">
      <NCollapseItem :title="t('templates.params.groups.advanced')" name="advanced">
        <ParameterFields :fields="group.fields" :values="values" :disabled="disabled" :options-for="optionsFor"
          @update:values="emit('update:values', $event)" />
      </NCollapseItem>
    </NCollapse>
    <section v-else v-show="!visibleGroups || visibleGroups.includes(group.id)" class="parameter-section">
      <h3>{{ group.label }}</h3>
      <p v-if="group.id === 'points'" class="hint">{{ pointHint || t('templates.params.pointsHint', { max: group.fields.find(field => field.key === 'points')?.max ?? 300 }) }}</p>
      <p v-if="group.id === 'commands' && !group.fields.some(field => field.key === 'downlinkEnabled' && field.disabledReason)" class="hint">{{ t('templates.params.commandsHint') }}</p>
      <slot v-if="group.id === 'points'" name="point-assist" />
      <slot v-if="group.id === 'points'" name="point-fields"><ParameterFields :fields="group.fields" :values="values" :disabled="disabled" :options-for="optionsFor"
        @update:values="emit('update:values', $event)" /></slot>
      <ParameterFields v-else :fields="group.fields" :values="values" :disabled="disabled" :options-for="optionsFor"
        @update:values="emit('update:values', $event)" />
      <slot v-if="group.id === 'device'" name="connection-assist" />
      <slot v-if="group.id === 'cloud'" name="cloud-assist" />
    </section>
  </template>
</template>

<style scoped>
.parameter-section { padding-top: 16px; border-top: 1px solid var(--border); margin-top: 16px; }
h3 { margin: 0 0 16px; font-size: var(--fs-lg); }
.advanced { padding: 16px 0; border-top: 1px solid var(--border); margin-top: 16px; }
.hint { color: var(--text-2); font-size: var(--fs-xs); margin: 0 0 12px; }
</style>
