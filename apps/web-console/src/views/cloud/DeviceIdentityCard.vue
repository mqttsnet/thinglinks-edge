<script setup lang="ts">
/**
 * 设备编码归属（仅管理员）。
 *
 * 云端按设备编码认设备、下发命令、更新在线状态；一个编码第一次上云时归那个实例，
 * 之后别的实例再用就只记本地。这里给管理员看两件事：最近谁被拒了，以及每个编码归谁。
 * 授权与撤销都要二次确认 —— 它决定的是「哪个实例能以这台设备的名义向云端说话、接收发给它的命令」。
 */
import { computed, onMounted, ref } from 'vue';
import { NButton, NCard, NEmpty, NInput, NSpin, NTag, useDialog, useMessage } from 'naive-ui';
import { api, ApiError } from '../../api/client';
import type { DeviceIdentityConflict, DeviceIdentityOverview, DeviceIdentityUse, DeviceIdentityGrant } from '../../api/types.ts';
import { formatTime, t, type Key } from '../../i18n/index.ts';
import { identityRows, openConflicts } from './device-identity.ts';

const message = useMessage();
const dialog = useDialog();
const overview = ref<DeviceIdentityOverview>({ identities: [], conflicts: [] });
const loading = ref(false);
const keyword = ref('');

const USE_KEYS: Record<DeviceIdentityUse, Key> = {
  uplink: 'cloud.identity.use.uplink',
  presence: 'cloud.identity.use.presence',
  binding: 'cloud.identity.use.binding',
};
const SOURCE_KEYS: Record<DeviceIdentityGrant['source'], Key> = {
  auto: 'cloud.identity.source.auto',
  migration: 'cloud.identity.source.migration',
  admin: 'cloud.identity.source.admin',
};

const conflicts = computed(() => openConflicts(overview.value));
const rows = computed(() => identityRows(overview.value, keyword.value));

async function load() {
  loading.value = true;
  try { overview.value = await api.deviceIdentities(); }
  catch (e) { message.error(e instanceof ApiError ? e.message : t('cloud.identity.loadFailed')); }
  finally { loading.value = false; }
}

function grant(item: DeviceIdentityConflict) {
  dialog.warning({
    title: t('cloud.identity.grantTitle'),
    content: t('cloud.identity.grantContent', { nodeId: item.nodeId, instance: item.instanceId, owners: item.owners.join('、') || '—' }),
    positiveText: t('cloud.identity.grantConfirm'),
    negativeText: t('cloud.identity.cancel'),
    onPositiveClick: async () => {
      try {
        await api.grantDeviceIdentity(item.nodeId, item.instanceId);
        message.success(t('cloud.identity.granted'));
        await load();
      } catch (e) { message.error(e instanceof ApiError ? e.message : t('cloud.identity.actionFailed')); }
    },
  });
}

function revoke(nodeId: string, instanceId: string, last: boolean) {
  dialog.warning({
    title: t('cloud.identity.revokeTitle'),
    content: last
      ? t('cloud.identity.revokeLastContent', { nodeId, instance: instanceId })
      : t('cloud.identity.revokeContent', { nodeId, instance: instanceId }),
    positiveText: t('cloud.identity.revokeConfirm'),
    negativeText: t('cloud.identity.cancel'),
    onPositiveClick: async () => {
      try {
        await api.revokeDeviceIdentity(nodeId, instanceId);
        message.success(t('cloud.identity.revoked'));
        await load();
      } catch (e) { message.error(e instanceof ApiError ? e.message : t('cloud.identity.actionFailed')); }
    },
  });
}

onMounted(load);
</script>

<template>
  <NCard class="card" :bordered="false">
    <div class="head">
      <h3>{{ t('cloud.identity.title') }}</h3>
      <NButton size="small" :loading="loading" @click="load">{{ t('cloud.identity.refresh') }}</NButton>
    </div>
    <p class="hint">{{ t('cloud.identity.intro') }}</p>
    <NSpin :show="loading">
      <h4 class="sec">{{ t('cloud.identity.conflicts') }}</h4>
      <p v-if="!conflicts.length" class="hint">{{ t('cloud.identity.noConflicts') }}</p>
      <div v-else class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>{{ t('cloud.identity.nodeId') }}</th><th>{{ t('cloud.identity.refused') }}</th><th>{{ t('cloud.identity.owners') }}</th>
              <th>{{ t('cloud.identity.useCol') }}</th><th>{{ t('cloud.identity.count') }}</th><th>{{ t('cloud.identity.lastAt') }}</th><th />
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in conflicts" :key="`${item.nodeId}/${item.instanceId}`">
              <td class="mono">{{ item.nodeId }}</td>
              <td class="mono">{{ item.instanceId }}</td>
              <td class="mono">{{ item.owners.join(', ') || '—' }}</td>
              <td>{{ t(USE_KEYS[item.use]) }}</td>
              <td class="num">{{ item.count }}</td>
              <td>{{ formatTime(item.lastAt) }}</td>
              <td class="ops"><NButton size="tiny" @click="grant(item)">{{ t('cloud.identity.grantAction') }}</NButton></td>
            </tr>
          </tbody>
        </table>
      </div>

      <h4 class="sec">{{ t('cloud.identity.owned') }}</h4>
      <NInput v-model:value="keyword" size="small" clearable class="filter" :placeholder="t('cloud.identity.filter')" />
      <NEmpty v-if="!rows.length" :description="t('cloud.identity.empty')" style="padding: 20px 0" />
      <div v-else class="table-scroll">
        <table>
          <thead>
            <tr><th>{{ t('cloud.identity.nodeId') }}</th><th>{{ t('cloud.identity.instances') }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.nodeId">
              <td class="mono">
                {{ row.nodeId }}
                <NTag v-if="row.conflicted" size="small" type="warning" :bordered="false" class="flag">{{ t('cloud.identity.conflictFlag') }}</NTag>
                <NTag v-else-if="row.shared" size="small" :bordered="false" class="flag">{{ t('cloud.identity.sharedFlag') }}</NTag>
              </td>
              <td>
                <span v-for="item in row.instances" :key="item.instanceId" class="grant">
                  <NTag size="small" closable @close="revoke(row.nodeId, item.instanceId, row.instances.length === 1)">
                    <span class="mono">{{ item.instanceId }}</span>
                    <span class="src">· {{ t(SOURCE_KEYS[item.source]) }}</span>
                  </NTag>
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </NSpin>
  </NCard>
</template>

<style scoped>
.card { border-radius: var(--r); box-shadow: var(--shadow); margin-bottom: 16px; }
.head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.head h3 { margin: 0; font-size: var(--fs-md); }
h4.sec { margin: 18px 0 8px; font-size: var(--fs-sm); color: var(--text-2); }
.hint { font-size: var(--fs-xs); color: var(--muted); line-height: 1.7; margin: 0; max-width: 820px; }
.filter { max-width: 320px; margin-bottom: 8px; }
.table-scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: var(--fs-sm); }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
thead th { font-size: var(--fs-xs); font-weight: 600; color: var(--text-2); white-space: nowrap; }
.ops { text-align: right; white-space: nowrap; }
.flag { margin-left: 6px; }
.grant { display: inline-block; margin: 0 6px 4px 0; }
.src { margin-left: 4px; color: var(--muted); font-size: var(--fs-xs); }
</style>
