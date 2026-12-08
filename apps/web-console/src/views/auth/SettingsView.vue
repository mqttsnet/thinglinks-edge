<script setup lang="ts">
import { ref, onMounted, watch } from 'vue';
import { useRoute } from 'vue-router';
import { NTabs, NTab, NAlert } from 'naive-ui';
import SecuritySettingsPanel from './settings/SecuritySettingsPanel.vue';
import DataPolicyPanel from './settings/DataPolicyPanel.vue';
import AuditRetentionCard from '../audit/AuditRetentionCard.vue';
import OperationsAlertsPanel from './settings/OperationsAlertsPanel.vue';
import { usePermissions } from '../../api/permissions';
import RefreshButton from '../../components/RefreshButton.vue';
import { createSettingsPermissions } from './settings/settings-permissions';
import { t } from '../../i18n/index.ts';
const route = useRoute();
const requestedTab = () => route.query.tab === 'data' || route.query.tab === 'alerts' ? route.query.tab : 'security';
const tab = ref(requestedTab());
const { perms, loadPermissions } = usePermissions();
const permissions = createSettingsPermissions({ load: () => loadPermissions(true), read: () => perms.value });
async function refreshPermissions() {
  await permissions.refresh();
  if (!permissions.canManage.value && tab.value === 'alerts') tab.value = 'security';
}
onMounted(() => { void refreshPermissions(); });
watch(() => route.query.tab, () => {
  const next = requestedTab();
  tab.value = next === 'alerts' && !permissions.canManage.value ? 'security' : next;
});
</script>

<template>
  <div class="page">
    <div class="bar"><h2>{{ t('settings.title') }}</h2></div>
    <NAlert v-if="permissions.unknown.value || permissions.loading.value" :type="permissions.unknown.value ? 'warning' : 'info'" :bordered="false">
      <div class="permission-status"><span>{{ permissions.unknown.value ? t('settings.permissions.unknown') : t('settings.permissions.loading') }}</span>
        <RefreshButton :label="t('settings.permissions.retry')" :loading="permissions.loading.value" @click="refreshPermissions" />
      </div>
    </NAlert>
    <NTabs v-model:value="tab" type="line" animated><NTab name="security">{{ t('settings.tabs.security') }}</NTab><NTab name="data">{{ t('settings.tabs.data') }}</NTab><NTab v-if="permissions.canManage.value" name="alerts">{{ t('settings.tabs.alerts') }}</NTab></NTabs>
    <SecuritySettingsPanel v-show="tab === 'security'" />
    <div v-show="tab === 'data'"><DataPolicyPanel /><AuditRetentionCard v-if="permissions.canManage.value" /></div>
    <OperationsAlertsPanel v-if="permissions.canManage.value" v-show="tab === 'alerts'" />
  </div>
</template>

<style scoped>
.page { display:flex; flex-direction:column; gap:18px; }
.bar h2 { margin:0; font-size:var(--fs-xl); font-weight:600; }
.permission-status { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; }
</style>
