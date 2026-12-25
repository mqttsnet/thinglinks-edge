<script setup lang="ts">
/**
 * 云平台对接。
 *
 * 页面分成三块，顺序是有意的：**先状态、再参数、最后数据面**。
 * 打开这一页的人九成是在问「现在到底连上没有」，那件事必须在第一屏。
 *
 * 密钥字段永远拿不到明文（后端只回「设没设」），所以输入框留空 = 不修改，
 * 这条规则必须在界面上写死说明 —— 否则用户会以为留空是清空。
 */
import { ref, computed, onMounted, onUnmounted } from 'vue';
import {
  NButton, NCard, NForm, NFormItem, NInput, NSelect, NSwitch, NSpace,
  NAlert, NSpin, NTag, NInputNumber, useMessage, useDialog,
} from 'naive-ui';
import { api, ApiError } from '../../api/client';
import type {
  CloudConfigView, CloudStatus, CloudTenantView, CloudPresenceDiagnostic, SpoolMetrics, CipherFlag, EdgeMetrics,
  TlsMode, CertSummary, BrokerScheme, MqttVersion,
} from '../../api/types';
import {
  DEFAULT_BROKER_HOST, BROKER_SCHEMES, } from '../../api/types';
import { can } from '../../api/permissions';
import FieldHelp from '../../components/FieldHelp.vue';
import DeviceIdentityCard from './DeviceIdentityCard.vue';
import {
  splitBroker, joinBroker, isWs, isSecure,
  portOnSchemeChange, pathOnSchemeChange, defaultBroker,
} from './broker-url.ts';
import { summarizeOutage } from './outage-format.ts';
import { describeCorruption, describeSpoolCapacity, summarizeSpoolReplay } from './spool-health.ts';
import { tenantIdForForm, validateTenantForm } from './tenant-form.ts';
import type { ReplayProgress, OutageRecord } from '../../api/types.ts';
import { formatTime, t, type Key, serverText } from '../../i18n/index.ts';
import I18nText from '../../i18n/I18nText.ts';

const message = useMessage();
const dialog = useDialog();

const loading = ref(true);
const saving = ref(false);
const config = ref<CloudConfigView | null>(null);
const tenant = ref<CloudTenantView | null>(null);
const status = ref<CloudStatus | null>(null);
const presence = ref<CloudPresenceDiagnostic[]>([]);
const spool = ref<SpoolMetrics | null>(null);
/** 补传进度与预计完成。etaSec 为 null 时由 reason 说明原因，界面照原样转述 */
const replay = ref<ReplayProgress | null>(null);
/** 最近断网记录。当前状态答不了「昨晚断了多久」，这张表才能 */
const outages = ref<OutageRecord[] | null>(null);
/** 数据面明细。与 api.cloud() 的 spool 概要分开取：那边只够画一条提示，这边要画整张卡 */
const metrics = ref<EdgeMetrics | null>(null);
const replaying = ref(false);
let timer: number | undefined;

const canReplay = computed(() => can('replay:run'));
// 设备编码归属影响的是别的实例的设备，只给能管系统的人看和改
const canManageIdentities = computed(() => can('system:manage'));
const currentSpool = computed(() => metrics.value?.spool ?? spool.value);
const corruption = computed(() => describeCorruption(currentSpool.value?.corruption));

/** 补传按钮为什么不能点。**必须说清楚** —— 一个灰着不解释的按钮等于没有 */
const replayBlock = computed(() => {
  const m = metrics.value;
  if (!m) return t('cloud.replayBlock.loading');
  if (!m.spool) return t('cloud.replayBlock.noSpool');
  if (m.cloud !== 'configured') return t('cloud.replayBlock.noCloud');
  if (m.spool.pending === 0 && !m.spool.corruption) return t('cloud.replayBlock.noBacklog');
  return '';
});

async function doReplay() {
  replaying.value = true;
  try {
    const r = await api.replaySpool();
    // 报实数而不是「已触发」：现场要的是「到底补出去几条」
    if (r.failed > 0) message.warning(t('cloud.toast.replayPartial', { sent: r.sent }));
    else message.success(t('cloud.toast.replayDone', { sent: r.sent }));
    await refresh(true);
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('cloud.toast.replayFailed'));
  } finally {
    replaying.value = false;
  }
}

const form = ref({
  tenantId: '',
  enabled: true,
  /*
   * 地址在界面上拆成四段填，提交前拼回一整条 URL。
   *
   * 拆开是因为手敲整条 URL 最容易错在两处：协议写成 http、端口漏掉。
   * 下拉选协议就写不错，端口单独一格就漏不掉。
   *
   * 新装的现场直接给默认地址：绝大多数人接的就是公有云，
   * 让他去文档里翻一个固定不变的地址是没有必要的一步。
   */
  scheme: 'mqtt://' as BrokerScheme,
  host: DEFAULT_BROKER_HOST,
  port: 11883,
  /** 只有 ws/wss 用得上 */
  path: '/mqtt',
  clientId: '',
  deviceIdentification: '',
  username: '',
  password: '',
  cipherFlag: 0 as CipherFlag,
  signKey: '',
  encryptKey: '',
  encryptVector: '',
  /** 证书部分。ca/cert/key 留空一律表示「不修改」，与口令同一套语义 */
  tls: {
    mode: 'system' as TlsMode,
    ca: '',
    cert: '',
    key: '',
    rejectUnauthorized: true,
    servername: '',
  },
  connection: {
    mqttVersion: 5 as MqttVersion,
    keepaliveSec: 60,
    connectTimeoutSec: 15,
    autoReconnect: true,
    reconnectPeriodMs: 5000,
  },
  protocolVersion: 'v1',
  qos: 1 as 0 | 1 | 2,
});

const tenantValidation = computed(() => validateTenantForm(tenant.value, form.value.tenantId, form.value.clientId));
const tenantReadOnly = computed(() => !tenant.value || tenant.value.bound || tenant.value.source === 'unresolved');
const saveBlock = computed(() => tenantValidation.value.bindingError
  || tenantValidation.value.tenantError || tenantValidation.value.clientIdError);

const CIPHER_OPTIONS = computed(() => [
  { label: t('cloud.options.cipherPlain'), value: 0 },
  { label: t('cloud.options.cipherSm4'), value: 1 },
  { label: t('cloud.options.cipherAes'), value: 2 },
]);
const SCHEME_OPTIONS = BROKER_SCHEMES.map((value) => ({ label: value, value }));
const MQTT_VERSION_OPTIONS = computed(() => [
  { label: t('cloud.options.mqtt5'), value: 5 },
  { label: 'MQTT 3.1.1', value: 4 },
  { label: 'MQTT 3.1', value: 3 },
]);
const TLS_MODE_OPTIONS = computed(() => [
  { label: t('cloud.options.tlsSystem'), value: 'system' },
  { label: t('cloud.options.tlsCa'), value: 'ca' },
  { label: t('cloud.options.tlsMutual'), value: 'mutual' },
]);
const QOS_OPTIONS = computed(() => [
  { label: t('cloud.options.qos0'), value: 0 },
  { label: t('cloud.options.qos1'), value: 1 },
  { label: t('cloud.options.qos2'), value: 2 },
]);

async function refresh(quiet = false) {
  if (!quiet) loading.value = true;
  try {
    const r = await api.cloud();
    config.value = r.config;
    tenant.value = r.tenant;
    form.value.tenantId = tenantIdForForm(form.value.tenantId, r.tenant);
    status.value = r.status;
    spool.value = r.spool;
    replay.value = r.replay;
    outages.value = r.outages;
    presence.value = (await api.cloudPresence().catch(() => ({ devices: [] } as { devices: CloudPresenceDiagnostic[] }))).devices;
    // 单独一路，失败不影响上面的连接状态显示
    metrics.value = await api.edgeMetrics().catch(() => null);
    // 只在非静默刷新时回填表单，否则用户正在输入的内容会被轮询冲掉
    if (!quiet && r.config) {
      const parts = splitBroker(r.config.brokerUrl);
      form.value = {
        tenantId: tenantIdForForm(form.value.tenantId, r.tenant),
        enabled: r.config.enabled,
        scheme: parts.scheme,
        host: parts.host,
        port: parts.port,
        path: parts.path,
        clientId: r.config.clientId,
        deviceIdentification: r.config.deviceIdentification,
        username: r.config.username,
        password: '',
        cipherFlag: r.config.cipherFlag,
        signKey: '',
        encryptKey: '',
        encryptVector: '',
        tls: {
          mode: r.config.tls.mode,
          // 证书材料一律不回填：后端回的是摘要不是 PEM，
          // 拿摘要去填输入框，用户一保存就把真正的证书覆盖成一串摘要文字了
          ca: '',
          cert: '',
          key: '',
          rejectUnauthorized: r.config.tls.rejectUnauthorized,
          servername: r.config.tls.servername,
        },
        connection: { ...r.config.connection },
        protocolVersion: r.config.protocolVersion,
        qos: r.config.qos,
      };
    }
  } catch (e) {
    if (!quiet) message.error(e instanceof ApiError ? e.message : t('cloud.toast.loadFailed'));
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void refresh();
  timer = window.setInterval(() => void refresh(true), 5000);
});
onUnmounted(() => { if (timer) clearInterval(timer); });

const STATE_TEXT: Record<string, { key: Key; type: 'success' | 'error' | 'warning' | 'default' }> = {
  online: { key: 'cloud.state.online', type: 'success' },
  connecting: { key: 'cloud.state.connecting', type: 'warning' },
  offline: { key: 'cloud.state.offline', type: 'error' },
  disabled: { key: 'cloud.state.disabled', type: 'default' },
  unconfigured: { key: 'cloud.state.unconfigured', type: 'default' },
};
/** 状态文案：已知状态走词典，未知状态原样显示 */
function stateText(state: string): string {
  const entry = STATE_TEXT[state];
  return entry ? t(entry.key) : state;
}
const stateInfo = computed(() => {
  const entry = STATE_TEXT[status.value?.state ?? 'unconfigured'];
  return entry ? { text: t(entry.key), type: entry.type }
    : { text: status.value?.state ?? '—', type: 'default' as const };
});

/** 加密关闭时不必填密钥，界面也不该逼着填 */
const needsCipherKeys = computed(() => form.value.cipherFlag !== 0);

/** 拼回给后端的整条地址。拆拼规则与它的单测都在 ./broker-url.ts */
const brokerUrl = computed(() => joinBroker(form.value));

/** 链路加不加密，只看 scheme —— 与后端同一条规则 */
const secure = computed(() => isSecure(form.value.scheme));

/**
 * 换协议时把端口与路径一并带过去。规则与单测都在 ./broker-url.ts：
 * 端口只在用户没自己改过时跟随，路径只在为空时补默认值。
 */
function onSchemeChange(next: BrokerScheme) {
  form.value.port = portOnSchemeChange(form.value.port, next);
  form.value.path = pathOnSchemeChange(form.value.path, next);
  form.value.scheme = next;
}

/** mutual 才需要客户端证书；system 连 CA 都不用传 */
const needsCa = computed(() => form.value.tls.mode !== 'system');
const needsClientCert = computed(() => form.value.tls.mode === 'mutual');

/**
 * 地址改成明文、而库里存着证书 —— 保存会把那套证书清掉。
 *
 * 这件事必须**提前说**：证书是现场找运维要来的，被静默清掉之后
 * 没有任何地方能看出是哪一步弄丢的。
 */
const willDropCerts = computed(() =>
  !secure.value && config.value != null && config.value.tls.mode !== 'system');

/** 一键填默认地址。现场手敲域名最容易把协议和端口配错 */
function useDefaultBroker(tls: boolean) {
  Object.assign(form.value, defaultBroker(tls));
  if (!tls) form.value.tls.mode = 'system';
}

/**
 * 从文件读 PEM。
 *
 * 现场拿到的证书是 `.crt`/`.pem`/`.key` 文件，不是一段能复制的文本；
 * 逼着用户拿记事本打开再粘贴，很容易粘漏最后一行或带上多余字符。
 */
async function pickPem(field: 'ca' | 'cert' | 'key') {
  const el = document.createElement('input');
  el.type = 'file';
  el.accept = '.pem,.crt,.cer,.key,.txt,application/x-pem-file,text/plain';
  el.onchange = async () => {
    const file = el.files?.[0];
    if (!file) return;
    try {
      form.value.tls[field] = (await file.text()).trim();
    } catch {
      message.error(t('cloud.toast.readCertFailed'));
    }
  };
  el.click();
}

/** 摘要里的有效期给本地时间，别让人去换算 UTC */
const certValid = (c: CertSummary) =>
  `${formatTime(c.validFrom, 'date')} — ${formatTime(c.validTo, 'date')}`;

/** 已存过的密钥字段留空表示不改；没存过的必须填 */
function secretField(local: string, alreadySet: boolean | undefined): string | undefined {
  if (local !== '') return local;
  return alreadySet ? undefined : '';
}

async function save() {
  if (saveBlock.value) {
    message.error(saveBlock.value);
    return;
  }
  const tenantId = form.value.tenantId.trim();
  saving.value = true;
  try {
    if (!tenant.value?.bound) {
      const confirmed = await new Promise<boolean>((resolve) => {
        dialog.warning({
          title: t('cloud.bindDialog.title'),
          content: t('cloud.bindDialog.content', { tenantId }),
          positiveText: t('cloud.bindDialog.confirm'),
          negativeText: t('cloud.bindDialog.back'),
          closable: false,
          maskClosable: false,
          closeOnEsc: false,
          onPositiveClick: () => { resolve(true); },
          onNegativeClick: () => { resolve(false); },
        });
      });
      if (!confirmed) return;
      if (tenantId !== form.value.tenantId.trim() || saveBlock.value) {
        message.error(t('cloud.toast.tenantChanged'));
        return;
      }
    }
    const set = config.value?.secretsSet;
    const r = await api.saveCloud({
      tenantId,
      enabled: form.value.enabled,
      brokerUrl: brokerUrl.value,
      clientId: form.value.clientId.trim(),
      deviceIdentification: form.value.deviceIdentification.trim(),
      username: form.value.username.trim(),
      password: secretField(form.value.password, set?.password),
      cipherFlag: form.value.cipherFlag,
      signKey: secretField(form.value.signKey, set?.signKey),
      encryptKey: needsCipherKeys.value ? secretField(form.value.encryptKey, set?.encryptKey) : undefined,
      encryptVector: needsCipherKeys.value ? secretField(form.value.encryptVector, set?.encryptVector) : undefined,
      tls: {
        // 明文地址下强制 system：后端会拒绝「明文地址 + 证书」，
        // 界面这里跟着收敛，用户才不会卡在一个救不回来的报错上
        mode: secure.value ? form.value.tls.mode : 'system',
        ca: needsCa.value ? secretField(form.value.tls.ca, config.value?.tls.ca != null) : undefined,
        cert: needsClientCert.value
          ? secretField(form.value.tls.cert, config.value?.tls.cert != null) : undefined,
        key: needsClientCert.value ? secretField(form.value.tls.key, set?.tlsKey) : undefined,
        rejectUnauthorized: form.value.tls.rejectUnauthorized,
        servername: form.value.tls.servername.trim(),
      },
      connection: { ...form.value.connection },
      protocolVersion: form.value.protocolVersion.trim() || 'v1',
      qos: form.value.qos,
    });
    config.value = r.config;
    tenant.value = r.tenant;
    form.value.tenantId = tenantIdForForm(tenantId, r.tenant);
    status.value = r.status;
    // 保存成功后清空密钥输入框，避免明文长期停留在页面上
    form.value.password = '';
    form.value.signKey = '';
    form.value.encryptKey = '';
    form.value.encryptVector = '';
    form.value.tls.ca = '';
    form.value.tls.cert = '';
    form.value.tls.key = '';

    if (r.status.state === 'online') message.success(t('cloud.toast.savedOnline'));
    else if (r.status.state === 'disabled') message.success(t('cloud.toast.savedDisabled'));
    else message.warning(t('cloud.toast.savedRetrying', { state: stateText(r.status.state) }));
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('common.saveFailed'));
  } finally {
    saving.value = false;
  }
}

async function reconnect() {
  if (tenantValidation.value.bindingError) {
    message.error(tenantValidation.value.bindingError);
    return;
  }
  try {
    const r = await api.reconnectCloud();
    status.value = r.status;
    if (r.status.state === 'online') message.success(t('cloud.toast.reconnected'));
    else message.warning(t('cloud.toast.reconnectUnsuccessful', { error: serverText(r.status.lastError) || r.status.state }));
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('cloud.toast.reconnectFailed'));
  }
}

function unlink() {
  dialog.warning({
    title: t('cloud.unlinkDialog.title'),
    content: tenant.value?.tenantId
      ? t('cloud.unlinkDialog.contentTenant', { tenantId: tenant.value.tenantId })
      : t('cloud.unlinkDialog.content'),
    positiveText: t('cloud.unlinkDialog.confirm'),
    negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      try {
        const r = await api.unlinkCloud();
        status.value = r.status;
        config.value = null;
        message.success(t('cloud.toast.unlinked'));
        await refresh();
      } catch (e) {
        message.error(e instanceof ApiError ? e.message : t('common.operationFailed'));
      }
    },
  });
}

const mb = (n: number) => (n / 1024 / 1024).toFixed(1);
const kb = (n: number) => (n / 1024).toFixed(1);
const localTime = (iso: string | null) => formatTime(iso);

/**
 * SQLite 的 `datetime('now')` 是 **UTC**，且不带时区标记（`2026-08-27 08:46:02`）。
 * 直接丢给 `new Date()` 会被当成本地时间，于是同一张卡上「上次修改 08:46」
 * 与「上次连上 16:46」差了 8 小时 —— 看的人会以为是两回事。补上 Z 再转本地。
 */
const dbTime = (v: string | undefined) => formatTime(v);
</script>

<template>
  <div class="page">
    <div class="bar">
      <div>
        <h2>{{ t('cloud.title') }}</h2>
      </div>
    </div>

    <NSpin :show="loading">
      <!-- 第一屏：现在到底连上没有 -->
      <NCard class="card" :bordered="false">
        <div class="st">
          <span class="dot" :class="`s-${stateInfo.type}`" />
          <span class="st-text" :class="`t-${stateInfo.type}`">{{ stateInfo.text }}</span>
          <span v-if="status?.brokerUrl" class="mono muted">{{ status.brokerUrl }}</span>
          <NTag v-if="status?.configured" size="small" :bordered="false"
                :type="status.secure ? 'success' : 'default'">
            {{ status.secure ? t('cloud.status.tlsEncrypted') : t('cloud.plaintext') }}
          </NTag>
          <!-- 关掉证书校验是一次安全降级，必须一直挂在第一屏，而不是只在保存那一刻提一句 -->
          <NTag v-if="status?.secure && !status.rejectUnauthorized" size="small"
                :bordered="false" type="warning">{{ t('cloud.status.certNotVerified') }}</NTag>
          <div class="spacer" />
          <NButton size="small" :disabled="!status?.configured || !!tenantValidation.bindingError || saving" @click="reconnect">{{ t('cloud.status.reconnect') }}</NButton>
          <NButton size="small" quaternary type="error" :disabled="!config || saving" @click="unlink">{{ t('cloud.unlinkDialog.title') }}</NButton>
        </div>

        <div class="kv">
          <div><span class="lb">{{ t('cloud.status.tenant') }}</span><span class="mono">{{ tenant?.tenantId || '—' }}</span></div>
          <div><span class="lb">{{ t('cloud.status.gateway') }}</span><span class="mono">{{ status?.deviceIdentification || '—' }}</span></div>
          <div><span class="lb">{{ t('cloud.status.lastConnected') }}</span><span>{{ localTime(status?.connectedAt ?? null) }}</span></div>
          <div><span class="lb">{{ t('cloud.status.published') }}</span><span class="num">{{ t('cloud.status.batches', { count: status?.published ?? 0 }) }}</span></div>
          <div><span class="lb">{{ t('cloud.status.failed') }}</span><span class="num">{{ t('cloud.status.batches', { count: status?.failed ?? 0 }) }}</span></div>
        </div>

        <NAlert v-if="tenantValidation.bindingError" type="error" :bordered="false" style="margin-top:12px">
          {{ tenantValidation.bindingError }}
          <div style="margin-top:8px"><NButton size="small" :loading="loading" @click="refresh()">{{ t('cloud.status.refreshBinding') }}</NButton></div>
        </NAlert>

        <NAlert v-if="status?.lastError" type="warning" :bordered="false" style="margin-top:12px">
          {{ t('cloud.status.lastError', { time: localTime(status.lastErrorAt), error: serverText(status.lastError) }) }}
        </NAlert>

        <NAlert v-if="corruption" type="error" :title="t('cloud.corruption.title')" :bordered="false" style="margin-top:12px">
          {{ t('cloud.corruption.body') }}
          <div class="corruption-details">
            <span><I18nText k="cloud.corruption.file"><template #file><b class="mono">{{ corruption.fileName }}</b></template></I18nText></span>
            <span><I18nText k="cloud.corruption.offset"><template #offset><b>{{ corruption.offset }}</b></template></I18nText></span>
            <span>{{ t('cloud.corruption.size', { bytes: corruption.segmentBytes }) }}</span>
            <span>{{ corruption.reason }}</span>
            <span>{{ t('cloud.corruption.detectedAt', { time: localTime(corruption.detectedAt) }) }}</span>
          </div>
          <details class="recovery-guide">
            <summary>{{ t('cloud.corruption.guide') }}</summary>
            <ol>
              <li>{{ t('cloud.corruption.step1') }}</li>
              <li>{{ t('cloud.corruption.step2') }}</li>
              <li>{{ t('cloud.corruption.step3') }}</li>
              <li>{{ t('cloud.corruption.step4') }}</li>
            </ol>
            <p>{{ t('cloud.corruption.note') }}</p>
          </details>
        </NAlert>

        <NAlert v-if="currentSpool && (currentSpool.pending > 0 || corruption)" :type="corruption ? 'warning' : 'info'" :bordered="false" style="margin-top:12px">
          {{ t('cloud.status.spoolSummary', { summary: summarizeSpoolReplay(currentSpool, replay), used: mb(currentSpool.bytes), max: mb(currentSpool.maxBytes) }) }}
          <template v-if="corruption">
            <br /><span class="sm">{{ t('cloud.status.corruptedNote') }}</span>
          </template>
          <template v-else-if="replay?.etaSec === null">
            <br /><span class="sm muted">
              {{ t('cloud.status.noEtaNote') }}
            </span>
          </template>
        </NAlert>
      </NCard>

      <NCard v-if="status?.configured" class="card" :bordered="false">
        <div class="head"><h3>{{ t('cloud.presence.title') }}</h3><NButton size="small" @click="refresh()">{{ t('cloud.presence.refresh') }}</NButton></div>
        <p class="hint">{{ t('cloud.presence.hint') }}</p>
        <div v-if="presence.length" class="presence-diagnostics">
          <div v-for="item in presence" :key="item.deviceId" class="presence-row">
            <span class="mono">{{ item.deviceId }}</span>
            <NTag size="small" :type="item.desiredStatus === 'ONLINE' && item.confirmedStatus === 'ONLINE' ? 'success' : item.sourceConflict ? 'error' : 'warning'">
              {{ t('cloud.presence.status', { desired: item.desiredStatus ?? t('cloud.presence.pending'), confirmed: item.confirmedStatus ?? t('cloud.presence.pending') }) }}
            </NTag>
            <span class="muted">{{ t('cloud.presence.stats', { sources: item.sources.length, observed: item.observed, failures: item.failures }) }}</span>
            <span v-if="item.sourceConflict || item.lastError" class="error-text">{{ item.sourceConflict ? t('cloud.presence.conflict') : serverText(item.lastError) }}</span>
          </div>
        </div>
        <p v-else class="hint">{{ t('cloud.presence.empty') }}</p>
      </NCard>

      <!-- 第一屏半：数据面明细。紧跟状态卡，回答「数据到底走没走出去」 -->
      <NCard class="card" :bordered="false">
        <div class="head">
          <h3>
            {{ t('cloud.metrics.title') }}
            <FieldHelp>
              <p><I18nText k="cloud.metrics.help1"><template #batching><b>{{ t('cloud.metrics.help1Batching') }}</b></template></I18nText></p>
              <p><I18nText k="cloud.metrics.help2"><template #spool><b>{{ t('cloud.metrics.help2Spool') }}</b></template></I18nText></p>
              <p>{{ t('cloud.metrics.help3') }}</p>
            </FieldHelp>
          </h3>
          <NButton
            v-if="canReplay" size="small" :loading="replaying"
            :disabled="replayBlock !== ''" :title="replayBlock"
            @click="doReplay">{{ t('cloud.metrics.replayNow') }}</NButton>
        </div>

        <template v-if="metrics">
          <h4 class="sec">
            {{ t('cloud.metrics.batchTitle') }}
            <span class="lim mono">
              {{ t('cloud.metrics.batchLimits', { windowMs: metrics.batch.limits.windowMs, maxPoints: metrics.batch.limits.maxPoints, kb: Math.round(metrics.batch.limits.maxBytes / 1024) }) }}
            </span>
            <FieldHelp>
              <p><I18nText k="cloud.metrics.batchHelp1"><template #any><b>{{ t('cloud.metrics.batchHelp1Any') }}</b></template></I18nText></p>
              <p>{{ t('cloud.metrics.batchHelp2') }}</p>
            </FieldHelp>
          </h4>
          <div class="kv">
            <div>
              <span class="lb">{{ t('cloud.metrics.pending') }}</span>
              <span class="num">{{ t('cloud.metrics.pendingValue', { points: metrics.batch.pending, kb: kb(metrics.batch.pendingBytes) }) }}</span>
            </div>
            <div><span class="lb">{{ t('cloud.metrics.sent') }}</span><span class="num">{{ t('cloud.metrics.sentValue', { batches: metrics.batch.batches, points: metrics.batch.points }) }}</span></div>
            <div>
              <span class="lb">
                {{ t('cloud.metrics.failed') }}
                <FieldHelp>
                  <p>{{ t('cloud.metrics.failedHelp1') }}</p>
                  <p>{{ t('cloud.metrics.failedHelp2') }}</p>
                </FieldHelp>
              </span>
              <span class="num" :class="{ bad: metrics.batch.failures > 0 }">{{ t('cloud.metrics.pointsValue', { count: metrics.batch.failures }) }}</span>
            </div>
            <div><span class="lb">{{ t('cloud.metrics.spooled') }}</span><span class="num">{{ t('cloud.status.batches', { count: metrics.batch.spooled }) }}</span></div>
          </div>

          <template v-if="metrics.spool">
            <h4 class="sec">
              {{ t('cloud.metrics.spoolTitle') }}
              <span class="lim mono">{{ metrics.spool.policy }}</span>
              <FieldHelp>
                <p><I18nText k="cloud.metrics.spoolHelp1"><template #policy><b>{{ t('cloud.metrics.spoolHelp1Policy') }}</b></template></I18nText></p>
                <p>{{ t('cloud.metrics.spoolHelp2') }}</p>
                <p>{{ t('cloud.metrics.spoolHelp3') }}</p>
              </FieldHelp>
            </h4>
            <div class="kv">
              <div>
                <span class="lb">{{ corruption ? t('cloud.metrics.knownPending') : t('cloud.metrics.pendingResend') }}</span>
                <span class="num" :class="{ warn: metrics.spool.pending > 0 }">{{ t('cloud.metrics.messagesValue', { count: metrics.spool.pending }) }}</span>
              </div>
              <div>
                <span class="lb">{{ t('cloud.metrics.usage') }}</span>
                <span class="num" :class="{ bad: metrics.spool.usagePercent >= 90 }">
                  {{ t('cloud.metrics.usageValue', { used: mb(metrics.spool.bytes), max: mb(metrics.spool.maxBytes), percent: metrics.spool.usagePercent }) }}
                </span>
              </div>
              <div><span class="lb">{{ t('cloud.metrics.segments') }}</span><span class="num">{{ metrics.spool.segments }}</span></div>
              <div><span class="lb">{{ t('cloud.metrics.replayed') }}</span><span class="num">{{ t('cloud.metrics.messagesValue', { count: metrics.spool.replayed }) }}</span></div>
            </div>

            <NAlert v-if="metrics.spool.full" type="error" :bordered="false" style="margin-top:12px">
              {{ describeSpoolCapacity(metrics.spool) }}
              <br />{{ t('cloud.metrics.fullTotals', { oldest: metrics.spool.droppedOldest, newest: metrics.spool.droppedNewest, rejected: metrics.spool.rejected }) }}
            </NAlert>
            <NAlert
              v-else-if="metrics.spool.droppedOldest + metrics.spool.droppedNewest + metrics.spool.rejected > 0"
              type="warning" :bordered="false" style="margin-top:12px">
              {{ t('cloud.metrics.droppedHistory', { oldest: metrics.spool.droppedOldest, newest: metrics.spool.droppedNewest, rejected: metrics.spool.rejected }) }}
            </NAlert>
            <NAlert v-if="!corruption && metrics.spool.lastReplayError" type="error" :bordered="false" style="margin-top:12px">
              {{ t('cloud.metrics.lastReplayError', { error: metrics.spool.lastReplayError }) }}
            </NAlert>
            <NAlert v-if="!corruption && (metrics.spool.lastAppendError || metrics.spool.lastFlushError)" type="error" :bordered="false" style="margin-top:12px">
              {{ t('cloud.metrics.lastWriteError', { error: metrics.spool.lastAppendError || metrics.spool.lastFlushError || '' }) }}
            </NAlert>
          </template>
          <p v-else class="hint sec">
            <I18nText k="cloud.metrics.noSpool"><template #dropped><b>{{ t('cloud.metrics.noSpoolDropped') }}</b></template></I18nText>
          </p>

          <NAlert v-if="metrics.batch.lastError" type="warning" :bordered="false" style="margin-top:12px">
            {{ t('cloud.metrics.lastError', { error: serverText(metrics.batch.lastError) }) }}
          </NAlert>
        </template>
        <p v-else class="hint">{{ t('cloud.metrics.readFailed') }}</p>
      </NCard>

      <!-- 断网记录：事后追溯「昨晚断了多久、丢没丢、补完没有」 -->
      <NCard v-if="outages && outages.length" class="card" :title="t('cloud.outages.title')" :bordered="false">
        <template #header-extra>
          <span class="sm muted">{{ t('cloud.outages.count', { count: outages.length }) }}</span>
        </template>
        <div class="outages">
          <div v-for="o in outages" :key="o.id" class="outage">
            <span class="dot" :class="`s-${summarizeOutage(o).tone}`" />
            <div class="o-main">
              <div class="o-when mono">{{ dbTime(o.startedAt.replace('T', ' ').replace('Z', '')) }}</div>
              <div class="o-text" :class="`t-${summarizeOutage(o).tone}`">
                {{ summarizeOutage(o).text }}
              </div>
              <div v-if="o.note" class="sm muted">{{ serverText(o.note) }}</div>
            </div>
            <div class="o-num sm muted">
              {{ t('cloud.outages.peak', { count: o.peakPending }) }}
            </div>
          </div>
        </div>
      </NCard>

      <!-- 第二屏：接入参数 -->
      <NCard class="card" :title="t('cloud.form.title')" :bordered="false">
        <NForm label-placement="top" :disabled="saving || !tenant || tenant.source === 'unresolved'">
          <NFormItem v-bind="form.tenantId && tenantValidation.tenantError ? { validationStatus: 'error' as const } : {}">
            <template #label>
              {{ t('cloud.form.tenantId') }}
              <NTag v-if="tenant?.bound" size="small" :bordered="false" style="margin-left:8px">{{ t('cloud.form.tenantBound') }}</NTag>
              <FieldHelp>
                <p>{{ t('cloud.form.tenantHelp1') }}</p>
                <p>{{ t('cloud.form.tenantHelp2') }}</p>
                <p>{{ t('cloud.form.tenantHelp3') }}</p>
              </FieldHelp>
            </template>
            <NInput v-model:value="form.tenantId" class="mono" :readonly="tenantReadOnly"
                    :input-props="{ 'aria-label': t('cloud.form.tenantId'), inputmode: 'numeric' }"
                    :placeholder="t('cloud.form.tenantPlaceholder')" />
            <template #feedback>
              <span v-if="form.tenantId && tenantValidation.tenantError">{{ tenantValidation.tenantError }}</span>
              <span v-else-if="tenant?.source === 'legacy'" class="hint">{{ t('cloud.form.tenantLegacy') }}</span>
              <span v-else-if="tenant?.bound" class="hint">{{ t('cloud.form.tenantFixed') }}</span>
              <span v-else class="hint">{{ t('cloud.form.tenantFirstSave') }}</span>
            </template>
          </NFormItem>
          <NFormItem>
            <template #label>
              {{ t('cloud.form.enabled') }}
              <FieldHelp>
                <p><I18nText k="cloud.form.enabledHelp1"><template #keep><b>{{ t('cloud.form.enabledHelp1Keep') }}</b></template></I18nText></p>
                <p class="fh-warn">{{ t('cloud.form.enabledHelp2') }}</p>
              </FieldHelp>
            </template>
            <!-- 未配置时开关表示“保存后要不要连接”，不是当前状态；旁边写明，免得和上方“未配置”对不上 -->
            <div class="switch-line">
              <NSwitch v-model:value="form.enabled" />
              <span class="hint">{{ form.enabled ? t('cloud.form.enabledOn') : t('cloud.form.enabledOff') }}</span>
            </div>
          </NFormItem>

          <NFormItem>
            <template #label>
              {{ t('cloud.form.broker') }}
              <FieldHelp>
                <p><I18nText k="cloud.form.brokerHelp1">
                  <template #host><code>{{ DEFAULT_BROKER_HOST }}</code></template>
                  <template #plainPort><code>11883</code></template>
                  <template #securePort><code>11884</code></template>
                </I18nText></p>
                <p><I18nText k="cloud.form.brokerHelp2">
                  <template #decided><b>{{ t('cloud.form.brokerHelp2Decided') }}</b></template>
                  <template #mqtts><code>mqtts</code></template>
                  <template #wss><code>wss</code></template>
                  <template #mqtt><code>mqtt</code></template>
                  <template #ws><code>ws</code></template>
                </I18nText></p>
                <p><I18nText k="cloud.form.brokerHelp3"><template #kept><b>{{ t('cloud.form.brokerHelp3Kept') }}</b></template></I18nText></p>
                <p class="fh-warn"><I18nText k="cloud.form.brokerHelp4"><template #example><code>user:pass@host</code></template></I18nText></p>
              </FieldHelp>
            </template>
            <!-- 协议下拉 + 主机 + 端口：手敲整条 URL 最容易错在协议和端口这两处 -->
            <div class="addr">
              <NSelect
                class="addr-scheme mono" :value="form.scheme" :options="SCHEME_OPTIONS"
                :consistent-menu-width="false" @update:value="onSchemeChange" />
              <NInput v-model:value="form.host" class="mono addr-host"
                      :placeholder="DEFAULT_BROKER_HOST" />
              <span class="colon">:</span>
              <NInputNumber v-model:value="form.port" class="mono addr-port"
                            :min="1" :max="65535" :show-button="false" :placeholder="t('cloud.form.port')" />
              <NInput v-if="isWs(form.scheme)" v-model:value="form.path"
                      class="mono addr-path" placeholder="/mqtt" />
            </div>
            <template #feedback>
              <span class="quick">
                <!-- 无 href 的 a 默认不可聚焦，补 tabindex 与回车，别让只用键盘的人够不着 -->
                <a tabindex="0" @click="useDefaultBroker(true)"
                   @keydown.enter="useDefaultBroker(true)">{{ t('cloud.form.useDefaultSecure') }}</a>
                <span class="sep">·</span>
                <a tabindex="0" @click="useDefaultBroker(false)"
                   @keydown.enter="useDefaultBroker(false)">{{ t('cloud.form.useDefaultPlain') }}</a>
                <span class="sep">·</span>
                <!-- 拼出来的整条地址就在眼前，省得人去脑补四段拼起来是什么样 -->
                <span class="mono url">{{ brokerUrl }}</span>
                <span class="sep">·</span>
                <span :class="secure ? 'ok' : 'warn'">
                  {{ secure ? t('cloud.encrypted') : t('cloud.plaintext') }}
                </span>
              </span>
            </template>
          </NFormItem>

          <NSpace :size="14">
            <NFormItem style="flex:1;min-width:280px"
                       v-bind="form.clientId && tenantValidation.clientIdError ? { validationStatus: 'error' as const } : {}">
              <template #label>
                clientId
                <FieldHelp>
                  <p><I18nText k="cloud.form.clientIdHelp1"><template #format><b>{{ t('cloud.form.clientIdHelp1Format') }}</b></template></I18nText></p>
                  <p class="fh-warn"><I18nText k="cloud.form.clientIdHelp2"><template #notSame><b>{{ t('cloud.form.clientIdHelp2NotSame') }}</b></template></I18nText></p>
                  <p>{{ t('cloud.form.clientIdHelp3') }}</p>
                </FieldHelp>
              </template>
              <NInput v-model:value="form.clientId" class="mono" :placeholder="t('cloud.form.clientIdPlaceholder')" />
              <template #feedback>
                <span v-if="form.clientId && tenantValidation.clientIdError">{{ tenantValidation.clientIdError }}</span>
              </template>
            </NFormItem>
            <NFormItem style="flex:1;min-width:280px">
              <template #label>
                {{ t('cloud.form.deviceId') }}
                <FieldHelp>
                  <p><I18nText k="cloud.form.deviceIdHelp1">
                    <template #field><code>deviceIdentification</code></template>
                    <template #example><code>{{ t('cloud.form.topicExample') }}</code></template>
                  </I18nText></p>
                  <p><I18nText k="cloud.form.deviceIdHelp2">
                    <template #slash><code>/</code></template>
                    <template #plus><code>+</code></template>
                    <template #hash><code>#</code></template>
                  </I18nText></p>
                </FieldHelp>
              </template>
              <NInput v-model:value="form.deviceIdentification" class="mono" placeholder="edge-gw-01" />
            </NFormItem>
          </NSpace>

          <NSpace :size="14">
            <NFormItem style="flex:1;min-width:280px" :label="t('cloud.form.username')">
              <NInput v-model:value="form.username" class="mono" />
            </NFormItem>
            <NFormItem style="flex:1;min-width:280px">
              <template #label>
                {{ t('cloud.form.password') }}
                <span v-if="config?.secretsSet.password" class="kept">{{ t('cloud.form.secretKept') }}</span>
              </template>
              <NInput v-model:value="form.password" type="password" show-password-on="click"
                      :placeholder="config?.secretsSet.password ? t('cloud.form.keepBlank') : ''" />
            </NFormItem>
          </NSpace>

          <NFormItem>
            <template #label>
              signKey
              <span v-if="config?.secretsSet.signKey" class="kept">{{ t('cloud.form.secretKept') }}</span>
              <FieldHelp>
                <p><I18nText k="cloud.form.signKeyHelp1">
                  <template #field><code>dataSign</code></template>
                  <template #formula><code>{{ t('cloud.form.signKeyFormula') }}</code></template>
                </I18nText></p>
                <p class="fh-warn"><I18nText k="cloud.form.signKeyHelp2"><template #stillConnects><b>{{ t('cloud.form.signKeyHelp2Connects') }}</b></template></I18nText></p>
              </FieldHelp>
            </template>
            <NInput v-model:value="form.signKey" type="password" show-password-on="click"
                    :placeholder="config?.secretsSet.signKey ? t('cloud.form.keepBlank') : ''" />
          </NFormItem>

          <NSpace :size="14">
            <NFormItem style="flex:1;min-width:280px">
              <template #label>
                {{ t('cloud.form.cipher') }}
                <FieldHelp>
                  <p><I18nText k="cloud.form.cipherHelp1">
                    <template #field><code>dataBody</code></template>
                    <template #exact><b>{{ t('cloud.form.cipherHelp1Exact') }}</b></template>
                  </I18nText></p>
                  <p>{{ t('cloud.form.cipherHelp2') }}</p>
                </FieldHelp>
              </template>
              <NSelect v-model:value="form.cipherFlag" :options="CIPHER_OPTIONS" />
            </NFormItem>
            <NFormItem style="flex:1;min-width:280px" :label="t('cloud.form.qos')">
              <NSelect v-model:value="form.qos" :options="QOS_OPTIONS" />
            </NFormItem>
          </NSpace>

          <NSpace v-if="needsCipherKeys" :size="14">
            <NFormItem style="flex:1;min-width:280px">
              <template #label>
                encryptKey
                <span v-if="config?.secretsSet.encryptKey" class="kept">{{ t('cloud.form.secretKept') }}</span>
              </template>
              <NInput v-model:value="form.encryptKey" type="password" show-password-on="click"
                      :placeholder="config?.secretsSet.encryptKey ? t('cloud.form.keepBlank') : ''" />
            </NFormItem>
            <NFormItem style="flex:1;min-width:280px">
              <template #label>
                encryptVector
                <span v-if="config?.secretsSet.encryptVector" class="kept">{{ t('cloud.form.secretKept') }}</span>
              </template>
              <NInput v-model:value="form.encryptVector" type="password" show-password-on="click"
                      :placeholder="config?.secretsSet.encryptVector ? t('cloud.form.keepBlank') : ''" />
            </NFormItem>
          </NSpace>

          <NFormItem>
            <template #label>
              {{ t('cloud.form.topicVersion') }}
              <FieldHelp>
                <p><I18nText k="cloud.form.topicVersionHelp1">
                  <template #version><code>v1</code></template>
                  <template #example><code>{{ t('cloud.form.topicExample') }}</code></template>
                </I18nText></p>
                <p class="fh-warn"><I18nText k="cloud.form.topicVersionHelp2"><template #not><b>{{ t('cloud.form.topicVersionHelp2Not') }}</b></template></I18nText></p>
              </FieldHelp>
            </template>
            <NInput v-model:value="form.protocolVersion" class="mono ver-input" />
          </NFormItem>

          <!-- ── 连接参数。写死在代码里的时候现场没得调，这几项恰恰是要按现场调的 ── -->
          <h4 class="sec">
            {{ t('cloud.connection.title') }}
            <FieldHelp>
              <p><I18nText k="cloud.connection.help"><template #how><b>{{ t('cloud.connection.helpHow') }}</b></template></I18nText></p>
            </FieldHelp>
          </h4>

          <NSpace :size="14">
            <NFormItem style="flex:1;min-width:280px">
              <template #label>
                {{ t('cloud.connection.mqttVersion') }}
                <FieldHelp>
                  <p><I18nText k="cloud.connection.mqttVersionHelp1"><template #version><b>5.0</b></template></I18nText></p>
                  <p>{{ t('cloud.connection.mqttVersionHelp2') }}</p>
                  <p class="fh-warn">{{ t('cloud.connection.mqttVersionHelp3') }}</p>
                </FieldHelp>
              </template>
              <NSelect v-model:value="form.connection.mqttVersion" :options="MQTT_VERSION_OPTIONS" />
            </NFormItem>
            <NFormItem style="flex:1;min-width:280px">
              <template #label>
                {{ t('cloud.connection.keepalive') }}
                <FieldHelp>
                  <p>{{ t('cloud.connection.keepaliveHelp1') }}</p>
                  <p><I18nText k="cloud.connection.keepaliveHelp2"><template #when><b>{{ t('cloud.connection.keepaliveHelp2When') }}</b></template></I18nText></p>
                  <p class="fh-warn">{{ t('cloud.connection.keepaliveHelp3') }}</p>
                </FieldHelp>
              </template>
              <NInputNumber v-model:value="form.connection.keepaliveSec" :min="0" :max="65535">
                <template #suffix>{{ t('cloud.connection.seconds') }}</template>
              </NInputNumber>
            </NFormItem>
          </NSpace>

          <NSpace :size="14">
            <NFormItem style="flex:1;min-width:280px">
              <template #label>
                {{ t('cloud.connection.connectTimeout') }}
                <FieldHelp>
                  <p>{{ t('cloud.connection.connectTimeoutHelp') }}</p>
                </FieldHelp>
              </template>
              <NInputNumber v-model:value="form.connection.connectTimeoutSec" :min="1" :max="300">
                <template #suffix>{{ t('cloud.connection.seconds') }}</template>
              </NInputNumber>
            </NFormItem>
            <NFormItem style="flex:1;min-width:280px">
              <template #label>
                {{ t('cloud.connection.reconnectPeriod') }}
                <FieldHelp>
                  <p>{{ t('cloud.connection.reconnectPeriodHelp1') }}</p>
                  <p>{{ t('cloud.connection.reconnectPeriodHelp2') }}</p>
                </FieldHelp>
              </template>
              <NInputNumber
                v-model:value="form.connection.reconnectPeriodMs"
                :min="500" :max="300000" :step="500"
                :disabled="!form.connection.autoReconnect">
                <template #suffix>{{ t('cloud.connection.milliseconds') }}</template>
              </NInputNumber>
            </NFormItem>
          </NSpace>

          <NFormItem>
            <template #label>
              {{ t('cloud.connection.autoReconnect') }}
              <FieldHelp>
                <p>{{ t('cloud.connection.autoReconnectHelp1') }}</p>
                <p class="fh-warn"><I18nText k="cloud.connection.autoReconnectHelp2"><template #noRecover><b>{{ t('cloud.connection.autoReconnectHelp2NoRecover') }}</b></template></I18nText></p>
              </FieldHelp>
            </template>
            <NSwitch v-model:value="form.connection.autoReconnect" />
          </NFormItem>

          <NAlert v-if="!form.connection.autoReconnect" type="warning" :bordered="false"
                  style="margin-bottom:14px">
            {{ t('cloud.connection.autoReconnectOff') }}
          </NAlert>

          <!-- ── 传输加密。与上面的「报文加密」是两回事，标题里就把话说清楚 ── -->
          <h4 class="sec">
            {{ t('cloud.tls.title') }}
            <FieldHelp>
              <p><I18nText k="cloud.tls.help1">
                <template #link><b>{{ t('cloud.tls.help1Link') }}</b></template>
                <template #field><code>dataBody</code></template>
                <template #both><b>{{ t('cloud.tls.help1Both') }}</b></template>
              </I18nText></p>
              <p><I18nText k="cloud.tls.help2"><template #what><b>{{ t('cloud.tls.help2What') }}</b></template></I18nText></p>
            </FieldHelp>
          </h4>

          <p v-if="!secure" class="hint">
            <I18nText k="cloud.tls.plainNotice">
              <template #mqtts><code class="mono">mqtts://</code></template>
              <template #wss><code class="mono">wss://</code></template>
              <template #link><a class="quick" tabindex="0" @click="useDefaultBroker(true)"
                 @keydown.enter="useDefaultBroker(true)">{{ t('cloud.tls.useDefaultSecure') }}</a></template>
            </I18nText>
          </p>

          <NAlert v-if="willDropCerts" type="warning" :bordered="false" style="margin:10px 0">
            <I18nText k="cloud.tls.dropCerts"><template #clear><b>{{ t('cloud.tls.dropCertsClear') }}</b></template></I18nText>
          </NAlert>

          <template v-if="secure">
            <NSpace :size="14">
              <NFormItem style="flex:1;min-width:280px">
                <template #label>
                  {{ t('cloud.tls.mode') }}
                  <FieldHelp>
                    <p><I18nText k="cloud.tls.modeHelpSystem"><template #name><b>{{ t('cloud.tls.modeSystem') }}</b></template></I18nText></p>
                    <p><I18nText k="cloud.tls.modeHelpCa"><template #name><b>{{ t('cloud.tls.modeCa') }}</b></template></I18nText></p>
                    <p><I18nText k="cloud.tls.modeHelpMutual"><template #name><b>{{ t('cloud.tls.modeMutual') }}</b></template></I18nText></p>
                  </FieldHelp>
                </template>
                <NSelect v-model:value="form.tls.mode" :options="TLS_MODE_OPTIONS" />
              </NFormItem>
              <NFormItem style="flex:1;min-width:280px">
                <template #label>
                  {{ t('cloud.tls.sni') }}
                  <FieldHelp>
                    <p>{{ t('cloud.tls.sniHelp1') }}</p>
                    <p><I18nText k="cloud.tls.sniHelp2"><template #case><b>{{ t('cloud.tls.sniHelp2Case') }}</b></template></I18nText></p>
                  </FieldHelp>
                </template>
                <NInput v-model:value="form.tls.servername" class="mono" :placeholder="t('cloud.tls.sniPlaceholder')" />
              </NFormItem>
            </NSpace>

            <template v-if="needsCa">
              <NFormItem>
                <template #label>
                  {{ t('cloud.tls.ca') }}
                  <span v-if="config?.tls.ca" class="kept">{{ t('cloud.tls.uploadedKept') }}</span>
                  <FieldHelp>
                    <p><I18nText k="cloud.tls.caHelp1">
                      <template #platform><b>{{ t('cloud.tls.caHelp1Platform') }}</b></template>
                      <template #crt><code>ca.crt</code></template>
                      <template #pem><code>ca.pem</code></template>
                    </I18nText></p>
                    <p>{{ t('cloud.tls.caHelp2') }}</p>
                    <p class="fh-warn">{{ t('cloud.tls.caHelp3') }}</p>
                  </FieldHelp>
                </template>
                <div class="pem">
                  <NInput v-model:value="form.tls.ca" type="textarea" class="mono pem-in"
                          :rows="3" :placeholder="config?.tls.ca ? t('cloud.form.keepBlank') : '-----BEGIN CERTIFICATE-----'" />
                  <NButton size="small" @click="pickPem('ca')">{{ t('cloud.tls.chooseFile') }}</NButton>
                </div>
                <template v-if="config?.tls.ca" #feedback>
                  <span class="cert">
                    <b>{{ config.tls.ca.subject }}</b>
                    <span class="sep">·</span>{{ certValid(config.tls.ca) }}
                    <span v-if="config.tls.ca.expired" class="warn">{{ t('cloud.tls.expired') }}</span>
                    <span class="sep">·</span>
                    <span class="fp mono">{{ config.tls.ca.fingerprint }}</span>
                  </span>
                </template>
              </NFormItem>
            </template>

            <template v-if="needsClientCert">
              <NFormItem>
                <template #label>
                  {{ t('cloud.tls.clientCert') }}
                  <span v-if="config?.tls.cert" class="kept">{{ t('cloud.tls.uploadedKept') }}</span>
                  <FieldHelp>
                    <p><I18nText k="cloud.tls.clientCertHelp1"><template #file><code>client.crt</code></template></I18nText></p>
                    <p><I18nText k="cloud.tls.clientCertHelp2"><template #same><b>{{ t('cloud.tls.clientCertHelp2Same') }}</b></template></I18nText></p>
                  </FieldHelp>
                </template>
                <div class="pem">
                  <NInput v-model:value="form.tls.cert" type="textarea" class="mono pem-in"
                          :rows="3" :placeholder="config?.tls.cert ? t('cloud.form.keepBlank') : '-----BEGIN CERTIFICATE-----'" />
                  <NButton size="small" @click="pickPem('cert')">{{ t('cloud.tls.chooseFile') }}</NButton>
                </div>
                <template v-if="config?.tls.cert" #feedback>
                  <span class="cert">
                    <b>{{ config.tls.cert.subject }}</b>
                    <span class="sep">·</span>{{ certValid(config.tls.cert) }}
                    <span v-if="config.tls.cert.expired" class="warn">{{ t('cloud.tls.expired') }}</span>
                    <span class="sep">·</span>
                    <span class="fp mono">{{ config.tls.cert.fingerprint }}</span>
                  </span>
                </template>
              </NFormItem>

              <NFormItem>
                <template #label>
                  {{ t('cloud.tls.clientKey') }}
                  <span v-if="config?.secretsSet.tlsKey" class="kept">{{ t('cloud.form.secretKept') }}</span>
                  <FieldHelp>
                    <p><I18nText k="cloud.tls.clientKeyHelp1"><template #file><code>client.key</code></template></I18nText></p>
                    <p class="fh-warn"><I18nText k="cloud.tls.clientKeyHelp2">
                      <template #unencrypted><b>{{ t('cloud.tls.clientKeyHelp2Unencrypted') }}</b></template>
                      <template #command><code>openssl pkcs8 -topk8 -nocrypt -in enc.key -out plain.key</code></template>
                    </I18nText></p>
                  </FieldHelp>
                </template>
                <div class="pem">
                  <NInput v-model:value="form.tls.key" type="textarea" class="mono pem-in"
                          :rows="3" :placeholder="config?.secretsSet.tlsKey ? t('cloud.form.keepBlank') : '-----BEGIN PRIVATE KEY-----'" />
                  <NButton size="small" @click="pickPem('key')">{{ t('cloud.tls.chooseFile') }}</NButton>
                </div>
              </NFormItem>
            </template>

            <NFormItem>
              <template #label>
                {{ t('cloud.tls.verify') }}
                <FieldHelp>
                  <p><I18nText k="cloud.tls.verifyHelp1"><template #dont><b>{{ t('cloud.tls.verifyHelp1Dont') }}</b></template></I18nText></p>
                  <p class="fh-warn"><I18nText k="cloud.tls.verifyHelp2"><template #noVerify><b>{{ t('cloud.tls.verifyHelp2NoVerify') }}</b></template></I18nText></p>
                  <p>{{ t('cloud.tls.verifyHelp3') }}</p>
                </FieldHelp>
              </template>
              <NSwitch v-model:value="form.tls.rejectUnauthorized" />
            </NFormItem>

            <NAlert v-if="!form.tls.rejectUnauthorized" type="warning" :bordered="false"
                    style="margin-bottom:14px">
              <I18nText k="cloud.tls.verifyOff"><template #cannot><b>{{ t('cloud.tls.verifyOffCannot') }}</b></template></I18nText>
            </NAlert>
          </template>

          <NAlert type="info" :bordered="false">
            {{ t('cloud.secretsInfo') }}
          </NAlert>
        </NForm>

        <template #footer>
          <NSpace justify="space-between" align="center">
            <span v-if="config" class="muted sm">
              {{ t('cloud.footer.updated', { time: dbTime(config.updatedAt), user: config.updatedBy }) }}
            </span>
            <span v-else class="muted sm">{{ t('cloud.footer.notConfigured') }}</span>
            <NButton type="primary" :loading="saving" :disabled="!!saveBlock" :title="saveBlock"
                     @click="save">{{ form.enabled ? t('cloud.footer.saveConnect') : t('cloud.footer.saveOnly') }}</NButton>
          </NSpace>
        </template>
      </NCard>
    </NSpin>
    <DeviceIdentityCard v-if="canManageIdentities" />
  </div>
</template>

<style scoped>
.page { display: flex; flex-direction: column; gap: 18px; }
.switch-line { display: flex; align-items: center; gap: 10px; }
.bar h2 { margin: 0; font-size: var(--fs-xl); font-weight: 600; }
.card { border-radius: var(--r); box-shadow: var(--shadow); margin-bottom: 16px; }
.head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
.head h3 { margin: 0; font-size: var(--fs-md); }
h4.sec {
  display: flex; align-items: center; gap: 8px;
  margin: 18px 0 8px; font-size: var(--fs-sm); color: var(--text-2);
}
.lim { font-size: var(--fs-xs); color: var(--muted); font-weight: 400; }
.num.warn { color: var(--warning); }
.num.bad { color: var(--error); }
.hint { font-size: var(--fs-xs); color: var(--muted); line-height: 1.7; margin: 0; }
.hint.sec { margin-top: 18px; }
.presence-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; padding: 8px 0; border-bottom: 1px solid var(--border); font-size: var(--fs-sm); }
.presence-row:last-child { border-bottom: none; }
.presence-row .error-text { flex-basis: 100%; color: var(--error); font-size: var(--fs-xs); }
.corruption-details { display: flex; flex-wrap: wrap; gap: 6px 20px; margin-top: 10px; font-size: var(--fs-xs); }
.recovery-guide { margin-top: 12px; }
.recovery-guide summary { width: fit-content; padding: 4px 10px; border: 1px solid currentColor;
  border-radius: 4px; cursor: pointer; font-weight: 500; }
.recovery-guide summary:focus-visible { outline: 2px solid currentColor; outline-offset: 3px; }
.recovery-guide ol { margin: 12px 0 8px; padding-left: 22px; }
.recovery-guide li + li { margin-top: 8px; }
.recovery-guide p { margin: 8px 0 0; }

.st { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.spacer { margin-left: auto; }
.dot { width: 9px; height: 9px; border-radius: 50%; flex: none; background: var(--muted); }
.dot.s-success { background: var(--success); }
.dot.s-error { background: var(--error); }
.dot.s-warning { background: var(--warning); }
.st-text { font-size: var(--fs-lg); font-weight: 600; }
.st-text.t-success { color: var(--success); }
.st-text.t-error { color: var(--error); }
.st-text.t-warning { color: var(--warning); }

/* 状态明细：窄屏自动降到两列或一列，不横向挤 */
.kv {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 10px 20px; margin-top: 14px; font-size: var(--fs-sm);
}
.kv > div { display: flex; justify-content: space-between; gap: 10px; }
.lb { color: var(--muted); }
.muted { color: var(--muted); }

/* 一键填地址 / 当前是否加密。放在输入框的 feedback 位，不占额外一行。
   下方留白是必要的：贴着下一个字段时，这行会被读成下一个字段的说明 */
.quick { display: inline-block; padding-bottom: 8px; font-size: var(--fs-xs); color: var(--muted); }
.quick a, a.quick { color: var(--primary); cursor: pointer; }
.quick a:hover, a.quick:hover { text-decoration: underline; }
.quick a:focus-visible, a.quick:focus-visible {
  outline: 2px solid rgba(var(--primary-glow), .5); outline-offset: 2px; border-radius: 3px;
}
.quick .sep, .cert .sep { margin: 0 6px; opacity: .45; }
.quick .ok { color: var(--success); }
.quick .warn, .cert .warn { color: var(--warning); }

/* PEM 输入：文本框占满，选文件的按钮贴在右侧顶端 */
.pem { display: flex; align-items: flex-start; gap: 10px; width: 100%; }
.pem-in { flex: 1; }
.pem-in :deep(textarea) { font-size: var(--fs-xs); line-height: 1.5; }

/* 已存证书的摘要。指纹很长，窄屏时让它自己断行而不是把卡片撑宽 */
.cert { font-size: var(--fs-xs); color: var(--muted); }
.cert .fp { word-break: break-all; opacity: .8; }
.sm { font-size: var(--fs-xs); }
/* 「已设置」提示紧跟在标签后面，弱化处理，不跟字段名抢注意力 */
.kept { margin-left: 8px; font-size: var(--fs-xs); font-weight: 400; color: var(--muted); }
.ver-input { max-width: 160px; }

/* 协议 + 主机 + 端口（+ ws 的 path）排成一行，窄屏时端口和 path 换行不挤主机 */
.addr { display: flex; align-items: center; gap: 8px; width: 100%; flex-wrap: wrap; }
/* NSelect 默认 width:100%，只写 flex:0 0 auto 会让它按 100% 算基准、独占一行。
   必须给死宽度 */
.addr-scheme { flex: 0 0 118px; width: 118px; }
.addr-host { flex: 1 1 220px; min-width: 160px; }
.addr-port { flex: 0 0 110px; }
.addr-path { flex: 0 0 160px; }
.addr .colon { color: var(--muted); margin: 0 -3px; }
/* 拼出来的整条地址：给得出来但不抢眼，长了就省略 */
.quick .url { max-width: 42ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  vertical-align: bottom; display: inline-block; }
/* 断网记录：一条一行，红点在最左，扫一眼就知道哪次丢过数据 */
.outages { display: flex; flex-direction: column; gap: 10px; }
.outage { display: flex; align-items: flex-start; gap: 10px; }
.o-main { flex: 1; min-width: 0; }
.o-when { font-size: var(--fs-xs); color: var(--muted); }
.o-text { font-size: var(--fs-sm); margin-top: 1px; }
.o-num { white-space: nowrap; padding-top: 12px; }

</style>
