<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { NAlert, NButton, NEmpty, NPopconfirm, NSpace, NSpin, NTag, useMessage } from 'naive-ui';
import { ApiError } from '../../api/client';
import { can } from '../../api/permissions';
import type { FlowTemplate } from '../../api/types';
import { localTime } from '../../api/datetime';
import { configurableTemplate, groupByCategory, isBuiltin, templateDescription, templateName } from './template-model';
import { useTemplateLibrary } from './composables/useTemplateLibrary';
import TemplateFilters from './components/TemplateFilters.vue';
import TemplateEditDialog from './components/TemplateEditDialog.vue';
import TemplateDeployDialog from './components/TemplateDeployDialog.vue';
import RefreshButton from '../../components/RefreshButton.vue';
import { t, serverText } from '../../i18n/index.ts';
const message = useMessage();
const { templates, instances, loading, error, instanceError, filters, filtered, protocolOptions, refresh, remove, download } = useTemplateLibrary();
const manage = computed(() => can('template:manage'));
const editor = ref<InstanceType<typeof TemplateEditDialog>>();
const deployer = ref<InstanceType<typeof TemplateDeployDialog>>();
const groups = computed(() => groupByCategory(filtered.value));
function protocolLabel(id: string) { return protocolOptions.value.find((option) => option.value === id)?.label ?? id.toUpperCase(); }
function sourceLabel(template: FlowTemplate) {
  if (template.derivedFrom) return t('templates.library.builtinCopy', { revision: template.derivedFrom.revision });
  return template.source === 'upload' ? t('templates.library.fileImport') : instances.value.find((item) => item.id === template.source)?.name ?? template.source;
}
function controlLabel(template: FlowTemplate): string {
  if (!isBuiltin(template)) return '';
  const field = template.parameters?.find(item => item.key === 'downlinkEnabled');
  return field ? t(field.disabledReason ? 'templates.library.collectOnly' : 'templates.library.optionalControl') : '';
}
async function downloadTemplate(template: FlowTemplate) {
  try { await download(template); }
  catch (e) { message.error(e instanceof ApiError ? e.message : t('templates.library.downloadFailed')); }
}
async function deleteTemplate(template: FlowTemplate) {
  try { await remove(template); message.success(t('templates.library.deleted')); }
  catch (e) { message.error(e instanceof ApiError ? e.message : t('templates.library.deleteFailed')); }
}
async function saved() { message.success(t('templates.library.saved')); await refresh(); }
onMounted(refresh);
</script>

<template>
  <div class="page">
    <div class="bar">
      <h2>{{ t('templates.library.title') }}</h2>
      <NSpace><RefreshButton :loading="loading" :label="t('templates.library.refresh')" @click="refresh" />
        <NButton v-if="manage" type="primary" size="small" @click="editor?.open()">{{ t('templates.library.create') }}</NButton></NSpace>
    </div>
    <TemplateFilters v-model:value="filters" :protocols="protocolOptions" />
    <NAlert v-if="error" type="error" :bordered="false" class="notice">{{ error }}</NAlert>
    <NAlert v-if="instanceError" type="warning" :bordered="false" class="notice">{{ instanceError }}</NAlert>
    <NSpin :show="loading">
      <NEmpty v-if="!loading && !filtered.length" class="empty" :description="t(templates.length ? 'templates.library.emptyFiltered' : 'templates.library.empty')">
        <template #extra><p class="sub">{{ t(templates.length ? 'templates.library.emptyFilteredHint' : 'templates.library.emptyHint') }}</p></template>
      </NEmpty>
      <div v-else class="groups">
        <section v-for="group in groups" :key="group.category" class="group">
          <h3 class="group-title">{{ group.label }}<span>{{ group.items.length }}</span></h3>
          <div class="grid">
            <article v-for="template in group.items" :key="template.id" class="card">
              <header class="card-head">
                <h4>{{ templateName(template) }}</h4>
                <NTag size="small" :type="isBuiltin(template) ? 'info' : 'default'" :bordered="false">{{ t(isBuiltin(template) ? 'templates.library.builtin' : 'templates.library.mine') }}</NTag>
              </header>
              <div v-if="template.protocols?.length || controlLabel(template)" class="tags">
                <NTag v-for="protocol in template.protocols" :key="protocol" size="small" :bordered="false">{{ protocolLabel(protocol) }}</NTag>
                <NTag v-if="controlLabel(template)" size="small" :bordered="false">{{ controlLabel(template) }}</NTag>
              </div>
              <p v-if="template.description" class="description" :title="templateDescription(template)">{{ templateDescription(template) }}</p>
              <div class="meta">
                <span>{{ t('templates.common.counts', { nodes: template.nodeCount, tabs: template.tabCount }) }}</span>
                <span v-if="isBuiltin(template)">{{ t('templates.library.version', { revision: template.revision ?? '—' }) }}</span>
                <template v-else><span>{{ t('templates.library.source', { source: sourceLabel(template) }) }}</span><span>{{ template.createdBy }} · {{ localTime(template.createdAt) }}</span></template>
                <span v-if="template.requirements?.length">{{ t('templates.library.requirements', { count: template.requirements.length }) }}</span>
              </div>
              <NAlert v-if="template.warnings.length" type="warning" :bordered="false" class="notice">
                {{ t('templates.library.credentialWarning', { warnings: template.warnings.map(serverText).join(t('templates.common.semicolon')) }) }}
              </NAlert>
              <footer class="card-foot">
                <NButton size="small" type="primary" @click="deployer?.open(template)">{{ t(configurableTemplate(template) ? 'templates.library.configureAndDeploy' : 'templates.library.applyToInstance') }}</NButton>
                <NSpace v-if="!isBuiltin(template)" :size="4">
                  <NButton size="small" quaternary @click="downloadTemplate(template)">{{ t('common.download') }}</NButton>
                  <template v-if="manage">
                    <NButton size="small" quaternary @click="editor?.open(template)">{{ t('common.edit') }}</NButton>
                    <NPopconfirm @positive-click="deleteTemplate(template)">
                      <template #trigger><NButton size="small" quaternary type="error">{{ t('common.delete') }}</NButton></template>
                      {{ t('templates.library.deleteConfirm', { name: template.name }) }}
                    </NPopconfirm>
                  </template>
                </NSpace>
              </footer>
            </article>
          </div>
        </section>
      </div>
    </NSpin>
    <TemplateEditDialog ref="editor" :instances="instances" :protocols="protocolOptions" @saved="saved" />
    <TemplateDeployDialog ref="deployer" :instances="instances" :catalogue="templates" @saved="saved" @deployed="message.success($event, { duration: 8000 })" />
  </div>
</template>

<style scoped>
.page { padding: 4px 0; }
.bar { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
h2 { margin: 0; font-size: var(--fs-xl); }
.sub { color: var(--text-2); font-size: var(--fs-sm); margin: 4px 0 0; }
.groups { display: flex; flex-direction: column; gap: 24px; }
.group-title { display: flex; align-items: baseline; gap: 8px; margin: 0 0 12px; font-size: var(--fs-md); }
.group-title span { color: var(--muted); font-size: var(--fs-xs); font-weight: 400; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; }
.card { display: flex; flex-direction: column; gap: 10px; min-width: 0; padding: 16px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--r); transition: border-color .15s; }
.card:hover { border-color: var(--input-border); }
.card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
h4 { margin: 0; font-size: var(--fs-md); font-weight: 600; overflow-wrap: anywhere; }
.tags { display: flex; flex-wrap: wrap; gap: 6px; }
.description { margin: 0; color: var(--text-2); font-size: var(--fs-sm); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.meta { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: var(--fs-xs); color: var(--muted); }
.card-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: auto; padding-top: 4px; }
.notice { margin: 0; overflow-wrap: anywhere; }
.page > .notice { margin: 12px 0; }
.empty { padding: 48px 16px; }
@media (max-width: 560px) { .grid { grid-template-columns: 1fr; } }
</style>
