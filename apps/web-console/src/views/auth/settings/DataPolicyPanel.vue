<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  NAlert, NButton, NCard, NCheckbox, NForm, NFormItem,
  NInputNumber, NSelect, NSpace, NSpin, NTag, useMessage,
} from 'naive-ui';
import RefreshButton from '../../../components/RefreshButton.vue';
import { systemSettingsApi, type DataPolicyConfig, type DataPolicyView } from '../../../api/system-settings-api';
import { ApiError } from '../../../api/client';
import { can, loadPermissions } from '../../../api/permissions';
import { createSettingsDraft } from './draft-state';
import { useUnsavedGuard } from './useUnsavedGuard';

const draft = createSettingsDraft<DataPolicyConfig>();
const form = draft.value;
const current = ref<DataPolicyView | null>(null);
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const confirmLoss = ref(false);
const message = useMessage();
const manage = computed(() => can('system:manage'));
const dirty = draft.dirty;
useUnsavedGuard(dirty);

const policies = [
  { label: '拒绝新增缓存，保留已存数据', value: 'stop-accepting' },
  { label: '丢弃最新数据', value: 'drop-newest' },
  { label: '丢弃最旧分段，为新数据腾空间', value: 'drop-oldest' },
];
const lossChange = computed(() =>
  form.value && current.value
  && form.value.spoolFullPolicy !== current.value.config.spoolFullPolicy
  && form.value.spoolFullPolicy !== 'stop-accepting',
);

function update(key: keyof DataPolicyConfig, value: unknown) {
  if (form.value) form.value = { ...form.value, [key]: value };
}

const bytes = (value: number) => `${(value / 1048576).toLocaleString(undefined, { maximumFractionDigits: 1 })} MiB`;

async function refresh() {
  if (loading.value || saving.value) return;
  const ticket = draft.begin();
  loading.value = true;
  error.value = '';
  try {
    const result = await systemSettingsApi.dataPolicy();
    if (draft.receive(result.config, result.revision, ticket)) current.value = result;
  } catch (e) {
    error.value = e instanceof Error ? e.message : '读取数据策略失败';
  } finally {
    loading.value = false;
  }
}

async function save() {
  if (!form.value || draft.revision.value === null || saving.value) return;
  saving.value = true;
  error.value = '';
  try {
    const result = await systemSettingsApi.saveDataPolicy({ ...form.value }, draft.revision.value, confirmLoss.value);
    current.value = result;
    draft.committed(result.config, result.revision);
    confirmLoss.value = false;
    message.success('数据策略已保存，生效时机见下方说明');
  } catch (e) {
    error.value = e instanceof Error ? e.message : '保存失败';
    if (e instanceof ApiError && e.status === 409) {
      saving.value = false;
      await refresh();
      error.value = e.message;
    }
  } finally {
    saving.value = false;
  }
}

onMounted(() => {
  void loadPermissions();
  void refresh();
});
onBeforeUnmount(() => draft.dispose());
</script>

<template>
  <NCard title="数据与空间" :bordered="false">
    <template #header-extra>
      <RefreshButton :loading="loading" :disabled="saving" label="刷新数据策略" @click="refresh" />
    </template>
    <NAlert v-if="error" type="error" :bordered="false" class="notice">{{ error }}</NAlert>
    <NAlert v-if="draft.conflict.value" type="warning" :bordered="false" class="notice">策略已被其他人修改。你的草稿仍保留；请核对当前生效值，点击“放弃修改，加载最新”后重新编辑。</NAlert>
    <NAlert v-if="dirty" type="info" :bordered="false" class="notice">有未保存修改。刷新只更新当前状态，不会覆盖草稿。</NAlert>
    <NSpin :show="loading && !current">
      <template v-if="current && form">
        <div class="stats">
          <div>
            <span>历史采样</span>
            <b>{{ current.usage.historyRows.toLocaleString() }} 条</b>
          </div>
          <div>
            <span>断网缓存</span>
            <b>{{ bytes(current.usage.spoolBytes) }} / {{ bytes(current.effective.spoolMaxBytes) }}</b>
          </div>
          <div>
            <span>待补传</span>
            <b>{{ current.usage.spoolPending.toLocaleString() }} 条</b>
          </div>
        </div>
        <p class="hint"><NTag size="small">{{ current.configSource==='saved'?'控制台策略':'部署默认值' }}</NTag> 保存后重启仍保留。只有管理员可以修改。</p>
        <NForm label-placement="top" :disabled="!manage || saving">
          <div class="grid">
            <NFormItem label="历史采样条数上限">
              <NInputNumber
                :value="form.historyMaxRows"
                :min="0"
                :max="100000000"
                :step="10000"
                aria-label="历史采样条数上限"
                @update:value="update('historyMaxRows',$event)"
              />
              <template #feedback>当前生效 {{ current.effective.historyMaxRows.toLocaleString() }} 条。0 仅停止新增历史，不删除旧历史；非零上限不能低于已有条数。</template>
            </NFormItem>
            <NFormItem label="恒定值历史采样间隔（秒）">
              <NInputNumber
                :value="form.historyMinGapSec"
                :min="0"
                :max="86400"
                aria-label="恒定值历史采样间隔"
                @update:value="update('historyMinGapSec',$event)"
              />
              <template #feedback>当前生效 {{ current.effective.historyMinGapSec }} 秒。仅影响数值未变化时的历史采样，不改变协议采集周期。</template>
            </NFormItem>
            <NFormItem label="断网缓存上限（MiB）">
              <NInputNumber
                :value="form.spoolMaxBytes/1048576"
                :min="1"
                :max="1048576"
                :precision="0"
                aria-label="断网缓存上限"
                @update:value="update('spoolMaxBytes',$event===null?null:$event*1048576)"
              />
              <template #feedback>不允许低于当前占用。分段存储可能有一个分段的额外占用。</template>
            </NFormItem>
            <NFormItem label="补传速率上限（批/秒）">
              <NInputNumber
                :value="form.replayRatePerSec"
                :min="1"
                :max="1000"
                aria-label="补传速率上限"
                @update:value="update('replayRatePerSec',$event)"
              />
              <template #feedback>当前生效 {{ current.effective.replayRatePerSec }} 批/秒；{{ current.effective.replayRunning?'正在补传，新值下一轮使用':'下一轮补传使用新值' }}。</template>
            </NFormItem>
          </div>
          <NFormItem label="缓存满时处理">
            <NSelect
              :value="form.spoolFullPolicy"
              :options="policies"
              aria-label="缓存满时处理"
              @update:value="update('spoolFullPolicy',$event)"
            />
          </NFormItem>
          <NAlert type="warning" :bordered="false" class="notice">容量调整不会主动清理现有数据。缓存满时，无论丢弃还是拒绝，新到数据都可能无法保存；请结合业务选择并关注运维告警。</NAlert>
          <NCheckbox v-if="lossChange" v-model:checked="confirmLoss">我确认新的溢出策略可能丢弃数据，仅对后续写入生效。</NCheckbox>
        </NForm>
        <p class="hint">历史策略保存后生效，缓存策略从下一次入队使用，补传速率从下一轮使用。Node-RED 容器无需重启。</p>
        <p class="hint">实例日志当前按部署策略轮转（{{ bytes(current.logs.maxFileBytes) }} × {{ current.logs.maxFiles }}）；本页不修改宿主日志路径或清理命令。</p>
        <NSpace justify="end">
          <NButton :disabled="!dirty || saving" @click="draft.discard();confirmLoss=false">放弃修改，加载最新</NButton>
          <NButton
            v-if="manage"
            type="primary"
            :loading="saving"
            :disabled="!dirty || loading || draft.conflict.value || (!!lossChange && !confirmLoss)"
            @click="save"
          >保存数据策略</NButton>
        </NSpace>
      </template>
    </NSpin>
  </NCard>
</template>

<style scoped>
.notice {
  margin-bottom: 12px
}
.stats,.grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px
}
.stats {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  margin-bottom: 16px
}
.stats div {
  display: flex;
  flex-direction: column;
  gap: 6px
}
.stats span,.hint {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.7
}
.grid :deep(.n-input-number) {
  width: 100%
}
.hint {
  margin: 12px 0
}
@media(max-width:680px) {
  .stats,.grid {
    grid-template-columns: 1fr
  }
}
</style>
