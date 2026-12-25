<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { NAlert, NButton, NTag } from 'naive-ui';
import { can } from '../../../api/permissions';
import type { InstanceInventory, InstanceProtocolStatus, TemplateRequirement } from '../../../api/types';
import { t, serverText } from '../../../i18n/index.ts';
import I18nText from '../../../i18n/I18nText.ts';
const props = defineProps<{
  requirements: TemplateRequirement[]; inventory: InstanceInventory | null; readiness: InstanceProtocolStatus | null;
  loading: boolean; error: string; canInstall: boolean; installing: string; disabled: boolean;
}>();
const emit = defineEmits<{ install: [requirement: TemplateRequirement]; refresh: [] }>();
const rows = computed(() => props.requirements.map((requirement) => {
  const status = props.readiness?.protocols.flatMap((protocol) => protocol.packages)
    .find((item) => item.module === requirement.module && item.version === requirement.version);
  const observed = props.inventory?.ok ? props.inventory.modules.find((item) => item.module === requirement.module) : undefined;
  const protocol = props.readiness?.protocols.find(item => item.status === 'available' && item.requirements.some(dep => dep.module === requirement.module));
  const name = serverText(protocol?.name) ?? t('templates.dependencies.uploadComponent');
  return { requirement, name, status, installedVersion: status?.installedVersion ?? observed?.version,
    loaded: status ? status.installation === 'installed' && status.loaded : observed?.version === requirement.version
      && observed.enabled && observed.health === 'healthy' && requirement.nodeTypes.every((type) => observed.types.includes(type)),
  };
}));
</script>

<template>
  <section class="dependencies">
    <div class="section-heading">
      <h3>{{ t('templates.dependencies.title') }}</h3>
      <NButton size="tiny" :loading="loading" :disabled="disabled" @click="emit('refresh')">{{ t('templates.dependencies.recheck') }}</NButton>
    </div>
    <NAlert v-if="error || readiness?.inspectionError" type="warning" :bordered="false">
      {{ error || serverText(readiness?.inspectionError) }}
    </NAlert>
    <p v-if="!requirements.length" class="hint">{{ t('templates.dependencies.builtinOnly') }}</p>
    <div v-for="row in rows" :key="row.requirement.module" class="dependency-row">
      <div class="package-description">
        <b class="package-name">{{ row.name }}</b>
        <p class="hint">
          {{ t('templates.dependencies.requiredVersion', { version: row.requirement.version }) }} · {{ row.installedVersion ? t('templates.dependencies.instanceVersion', { version: row.installedVersion }) : t('templates.dependencies.instanceVersionUnknown') }}
          <template v-if="row.status">· {{ t(row.status?.packagePresent && row.status?.integrityValid ? 'templates.dependencies.packageVerified' : 'templates.dependencies.packageUnverified') }}
          · {{ t(row.status?.approval === 'missing' ? 'templates.dependencies.notApproved' : row.status?.approval === 'other' ? 'templates.dependencies.approvalOther' : row.status ? 'templates.dependencies.approved' : 'templates.dependencies.approvalUnknown') }}</template>
          <template v-else> · {{ t('templates.dependencies.managedByNodes') }}</template>
        </p>
      </div>
      <NTag v-if="row.loaded" size="small" type="success">{{ t('templates.dependencies.loaded') }}</NTag>
      <template v-else>
        <NTag size="small" type="warning">{{ t(row.status?.installation === 'version-mismatch' ? 'templates.dependencies.versionMismatch' : row.status?.installation === 'installed' ? 'templates.dependencies.partiallyLoaded' : 'templates.dependencies.needsSetup') }}</NTag>
        <RouterLink v-if="can('node:manage') && row.status?.approval === 'missing'" class="approve"
          :to="{ name: 'nodes', query: { approve: row.requirement.module } }" target="_blank">{{ t('templates.dependencies.approve') }}</RouterLink>
        <NButton v-if="canInstall && row.status" size="tiny" :loading="installing === row.requirement.module"
          :disabled="disabled || loading || !row.status || row.status.approval === 'missing'"
          @click="emit('install', row.requirement)">{{ t('templates.dependencies.install', { version: row.requirement.version }) }}</NButton>
      </template>
    </div>
    <p class="hint"><I18nText k="templates.dependencies.policyHint"><template #link><RouterLink to="/nodes" target="_blank">{{ t('templates.dependencies.nodesLink') }}</RouterLink></template></I18nText></p>
  </section>
</template>

<style scoped>
.section-heading, .dependency-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.section-heading { justify-content: space-between; }
h3 { margin: 0 0 12px; font-size: var(--fs-lg); }
.dependency-row { padding: 12px 0; border-bottom: 1px solid var(--border); }
.package-description { flex: 1 1 280px; min-width: 0; }
.package-name { font-size: var(--fs-sm); overflow-wrap: anywhere; }
.hint { color: var(--text-2); font-size: var(--fs-xs); margin: 4px 0 8px; }
a { color: var(--primary); }
.dependencies { margin-bottom: 20px; }
</style>
