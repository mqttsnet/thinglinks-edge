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
    <div class="bar"><h2>系统设置</h2><p class="sub">配置登录安全、数据保留与运维通知；每项设置均说明生效方式与影响范围</p></div>
    <NAlert v-if="permissions.unknown.value || permissions.loading.value" :type="permissions.unknown.value ? 'warning' : 'info'" :bordered="false">
      <div class="permission-status"><span>{{ permissions.unknown.value ? '权限信息加载失败，部分管理操作暂未显示。请重试以恢复完整功能，已编辑的设置草稿仍保留。' : '正在读取当前账号的设置权限…' }}</span>
        <RefreshButton label="重试加载权限" :loading="permissions.loading.value" @click="refreshPermissions" />
      </div>
    </NAlert>
    <NTabs v-model:value="tab" type="line" animated><NTab name="security">安全与会话</NTab><NTab name="data">数据与空间</NTab><NTab v-if="permissions.canManage.value" name="alerts">运维通知</NTab></NTabs>
    <SecuritySettingsPanel v-show="tab === 'security'" />
    <div v-show="tab === 'data'"><DataPolicyPanel /><AuditRetentionCard v-if="permissions.canManage.value" /></div>
    <OperationsAlertsPanel v-if="permissions.canManage.value" v-show="tab === 'alerts'" />
  </div>
</template>

<style scoped>
.page { display:flex; flex-direction:column; gap:18px; }
.bar h2 { margin:0; font-size:23px; font-weight:650; color:var(--primary); }
.sub { margin:4px 0 0; color:var(--muted); font-size:13px; }
.permission-status { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; }
</style>
