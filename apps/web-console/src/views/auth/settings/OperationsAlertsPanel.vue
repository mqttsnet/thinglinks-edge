<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import {
  NCard, NAlert, NButton, NForm, NFormItem, NInput, NInputNumber,
  NSpace, NSwitch, NTag, NEmpty, NSpin, useMessage,
} from 'naive-ui';
import RefreshButton from '../../../components/RefreshButton.vue';
import { alertsApi, type AlertConfig, type AlertEventsView } from '../../../api/system-settings-api';
import { ApiError } from '../../../api/client';
import { can, loadPermissions } from '../../../api/permissions';
import { createSettingsDraft } from './draft-state';
import { useUnsavedGuard } from './useUnsavedGuard';

const draft = createSettingsDraft<AlertConfig>();
const form = draft.value;
const loading = ref(false);
const saving = ref(false);
const eventsLoading = ref(false);
const testing = ref(false);
const error = ref('');
const eventsError = ref('');
const events = ref<AlertEventsView | null>(null);
const current = ref<AlertConfig | null>(null);
const dirty = draft.dirty;
useUnsavedGuard(dirty);

const manage = computed(() => can('system:manage'));
const message = useMessage();
let disposed = false;

const fields = [
  { key: 'cloudOfflineSec', label: '云连接断开持续时间（秒）', min: 10, max: 86400 },
  { key: 'spoolPercent', label: '缓存占用告警阈值（%）', min: 10, max: 100 },
  { key: 'diskPercent', label: '数据盘占用告警阈值（%）', min: 50, max: 99 },
  { key: 'debounceSec', label: '异常持续确认（秒）', min: 5, max: 3600 },
  { key: 'recoverySec', label: '恢复持续确认（秒）', min: 5, max: 3600 },
  { key: 'restartCount', label: '窗口内重启次数', min: 1, max: 100 },
  { key: 'restartWindowSec', label: '重启观察窗口（秒）', min: 60, max: 86400 },
  { key: 'certificateDays', label: '证书提前提醒（天）', min: 1, max: 365 },
  { key: 'retentionDays', label: '已处理事件保留（天）', min: 1, max: 365 },
] as const;
const cloudFields = [
  { key: 'productIdentification', label: '网关产品标识' },
  { key: 'versionNo', label: '网关绑定版本' },
  { key: 'serviceCode', label: '运维服务编码' },
  { key: 'propertyCode', label: '事件文本属性编码' },
] as const;

function update(key: keyof AlertConfig, value: unknown) {
  if (form.value) form.value = { ...form.value, [key]: value };
}

function updateCloud(key: keyof AlertConfig['cloud'], value: unknown) {
  if (form.value)
    form.value = { ...form.value, cloud: { ...form.value.cloud, [key]: value } };
}

async function refreshConfig() {
  if (loading.value || saving.value) return;
  loading.value = true;
  error.value = '';
  const ticket = draft.begin();
  try {
    const r = await alertsApi.config();
    if (draft.receive(r, r.revision, ticket)) current.value = r;
  } catch (e) {
    error.value = e instanceof Error ? e.message : '读取告警配置失败';
  } finally {
    loading.value = false;
  }
}

async function refreshEvents(older = false) {
  if (eventsLoading.value) return;
  const cursor = older ? events.value?.nextCursor : undefined;
  if (older && !cursor) return;
  eventsLoading.value = true;
  eventsError.value = '';
  try {
    const r = await alertsApi.events(cursor ?? undefined);
    if (!disposed) {
      const previous = events.value?.items ?? [];
      events.value = older
        ? {
            ...r,
            items: [
              ...previous,
              ...r.items.filter(item => !previous.some(existing => existing.id === item.id)),
            ],
          }
        : r;
    }
  } catch (e) {
    if (!disposed) eventsError.value = e instanceof Error ? e.message : '读取告警记录失败';
  } finally {
    eventsLoading.value = false;
  }
}

async function save() {
  if (!form.value || saving.value) return;
  saving.value = true;
  error.value = '';
  try {
    const r = await alertsApi.save({ ...form.value, revision: draft.revision.value! });
    current.value = r;
    draft.committed(r, r.revision);
    message.success('告警策略已保存，下一轮检测生效');
    await refreshEvents();
  } catch (e) {
    error.value = e instanceof Error ? e.message : '保存失败';
    if (e instanceof ApiError && e.status === 409) {
      saving.value = false;
      await refreshConfig();
      error.value = e.message;
    }
  } finally {
    saving.value = false;
  }
}

async function test() {
  if (testing.value || dirty.value) return;
  testing.value = true;
  try {
    await alertsApi.test();
    message.success('测试事件已记录，请在记录中查看上报状态');
    await refreshEvents();
  } catch (e) {
    eventsError.value = e instanceof Error ? e.message : '生成测试事件失败';
  } finally {
    testing.value = false;
  }
}

const format = (value: string | null) => value ? new Date(value).toLocaleString() : '尚未检测';
const phase = { triggered: '异常发生', recovered: '恢复正常', test: '测试事件' };
const delivery = { local: '仅本地记录', pending: '等待上报', published: 'MQTT 已发布' };

onMounted(() => {
  void loadPermissions();
  void refreshConfig();
  void refreshEvents();
});
onBeforeUnmount(() => {
  disposed = true;
  draft.dispose();
});
</script>

<template>
  <div class="alerts">
    <NCard title="运维告警策略" :bordered="false">
      <template #header-extra>
        <RefreshButton :loading="loading" :disabled="saving" label="刷新告警设置" @click="refreshConfig" />
      </template>
      <NAlert v-if="error" type="error" :bordered="false" class="notice">{{ error }}</NAlert>
      <NAlert v-if="draft.conflict.value" type="warning" :bordered="false" class="notice">其他管理员已修改策略，你的草稿仍保留。请放弃草稿加载最新配置后重新编辑。</NAlert>
      <NAlert v-else-if="dirty" type="info" :bordered="false" class="notice">有未保存修改，刷新不会覆盖草稿。</NAlert>
      <NSpin :show="loading && !current">
        <NForm v-if="form && current" label-placement="top" :disabled="saving || !manage">
          <NFormItem label="后台运维检测">
            <NSwitch :value="form.enabled" aria-label="后台运维检测" @update:value="update('enabled',$event)" />
          </NFormItem>
          <p class="hint">后台持续检测，无需打开此页。异常和恢复各记录一次；读不到状态不会当作恢复。手动停止实例不会触发反复重启告警。</p>
          <div class="grid">
            <NFormItem v-for="field in fields" :key="field.key" :label="field.label">
              <NInputNumber
                :value="form[field.key]"
                :min="field.min"
                :max="field.max"
                :aria-label="field.label"
                @update:value="update(field.key,$event)"
              />
            </NFormItem>
          </div>
          <NAlert type="info" :bordered="false" class="notice">事件最多保留 10,000 条；按保留天数和容量清理已完成记录，保留活动告警及待上报记录。容量满时会暂停记录新事件并提示处理。</NAlert>
          <NFormItem label="联动 ThingLinks Cloud">
            <NSwitch
              :value="form.cloud.enabled"
              aria-label="联动 ThingLinks Cloud"
              @update:value="updateCloud('enabled',$event)"
            />
          </NFormItem>
          <template v-if="form.cloud.enabled">
            <p class="hint">在网关绑定物模型中准备一个长度至少 1024 字符的文本属性保存运维事件，填写服务和属性编码。保存时读取当前网关模型校验，事件按官方 datas 协议上报；通知对象和规则继续在 Cloud 配置。</p>
            <div class="grid">
              <NFormItem v-for="field in cloudFields" :key="field.key" :label="field.label" required>
                <NInput
                  :value="form.cloud[field.key]"
                  :aria-label="field.label"
                  @update:value="updateCloud(field.key,$event)"
                />
              </NFormItem>
            </div>
            <NAlert type="warning" :bordered="false" class="notice">MQTT 已发布不等于云端入库或通知送达；重试可能重复，请在云端按事件 ID 去重。断网时事件留在本地待发；更换网关或映射后，旧目标事件不会自动发给新目标。</NAlert>
          </template>
          <p v-if="current.destination" class="hint">已确认网关：{{ current.destination.gatewayId }}</p>
          <NSpace justify="end">
            <NButton :disabled="!dirty||saving" @click="draft.discard()">放弃修改，加载最新</NButton>
            <NButton
              v-if="manage"
              type="primary"
              :disabled="!dirty||loading||draft.conflict.value"
              :loading="saving"
              @click="save"
            >保存告警策略</NButton>
          </NSpace>
        </NForm>
      </NSpin>
    </NCard>
    <NCard title="运维事件记录" :bordered="false">
      <template #header-extra>
        <NSpace>
          <RefreshButton :loading="eventsLoading" label="刷新事件" @click="refreshEvents()" />
          <NButton v-if="manage" :loading="testing" :disabled="dirty||!current||saving" @click="test">生成测试事件</NButton>
        </NSpace>
      </template>
      <p class="hint">测试仅使用已保存策略生成一条运维事件，不改变设备状态。启用云联动时，该事件也会进入 Cloud 上报队列。</p>
      <NAlert v-if="eventsError" type="error" :bordered="false" class="notice">{{ eventsError }}</NAlert>
      <template v-if="events">
        <p>活动告警 {{ events.active }} · 待上报 {{ events.pending }} <span class="hint">最近检测 {{ format(events.lastSampleAt) }}</span></p>
        <NAlert v-if="events.queueFull||events.samplingError" type="warning" :bordered="false" class="notice">{{ events.queueFull?'事件队列已满，请检查云连接与目标映射。':'' }} {{ events.samplingError }}</NAlert>
        <NEmpty v-if="!events.items.length&&!eventsLoading&&!eventsError" description="尚无运维事件" />
        <div v-for="event in events.items" :key="event.id" class="event">
          <div class="event-head">
            <strong>{{ phase[event.phase] }}</strong>
            <NTag size="small" :type="event.delivery==='pending'?'warning':'default'">{{ delivery[event.delivery] }}</NTag>
            <span class="hint">{{ format(event.occurredAt) }}</span>
          </div>
          <p>{{ event.message }}</p>
          <p class="hint">来源 {{ event.source }} · {{ event.id }}</p>
          <NAlert v-if="event.lastError" type="warning" :bordered="false">{{ event.lastError }}</NAlert>
        </div>
        <NSpace v-if="events.nextCursor" justify="center">
          <NButton :loading="eventsLoading" @click="refreshEvents(true)">加载更早记录</NButton>
        </NSpace>
      </template>
    </NCard>
  </div>
</template>

<style scoped>
.alerts {
  display: flex;
  flex-direction: column;
  gap: 16px
}
.notice {
  margin-bottom: 12px
}
.hint {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.7
}
.grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0 16px
}
.grid :deep(.n-input-number) {
  width: 100%
}
.event {
  padding: 12px 0;
  border-bottom: 1px solid var(--border);
  overflow-wrap: anywhere
}
.event-head {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap
}
.event p {
  margin: 8px 0
}
@media(max-width:680px) {
  .grid {
    grid-template-columns: 1fr
  }
}
</style>
