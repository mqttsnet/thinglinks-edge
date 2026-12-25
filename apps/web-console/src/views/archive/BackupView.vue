<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted } from 'vue';
import { NButton, NCard, NSpin, NAlert, NSpace, NSwitch, NTag, NTimePicker, NInputNumber, NProgress, useMessage } from 'naive-ui';
import { ApiError } from '../../api/client';
import { backupApi, type BackupSchedule, type BackupStatus } from '../../api/backup-api';
import type { BackupInspect } from '../../api/types';
import RefreshButton from '../../components/RefreshButton.vue';
import { backupProgress, backupRunning, backupStateLabel } from './backup-view-model';
import { formatTime, t } from '../../i18n/index.ts';
import I18nText from '../../i18n/I18nText.ts';

const message = useMessage();
const INCLUDED = ['backup.recovery.includedDatabase', 'backup.recovery.includedInstances'] as const;
const SEPARATE = ['backup.recovery.separateKey', 'backup.recovery.separateSpool', 'backup.recovery.separateDeployment', 'backup.recovery.separatePolicy'] as const;
const STEPS = ['backup.recovery.stepCheck', 'backup.recovery.stepStop', 'backup.recovery.stepRestore', 'backup.recovery.stepVerify'] as const;
const loading = ref(true), starting = ref(false), refreshing = ref(false);
const info = ref<BackupInspect | null>(null), status = ref<BackupStatus | null>(null);
const loadError = ref(''), statusError = ref('');
const current = computed(() => status.value?.current), latest = computed(() => status.value?.latest);
const busy = computed(() => starting.value || backupRunning(current.value?.state));
const history = computed(() => status.value?.history ?? []);
const progress = computed(() => current.value ? backupProgress(current.value) : null);
let timer: ReturnType<typeof setTimeout> | undefined;
let stopped = false, polling = false;
const localTime = (iso?: string | null) => formatTime(iso);
const humanSize = (bytes = 0) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB`
  : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
const errorText = (e: unknown) => e instanceof Error ? e.message : t('backup.readFailed');
async function loadStatus() {
  if (polling || stopped) return;
  polling = true;
  try { const result = await backupApi.status(); if (!stopped) { status.value = result; statusError.value = ''; } }
  catch (e) { if (!stopped) statusError.value = errorText(e); if (e instanceof ApiError && e.status === 401) stopped = true; }
  finally { polling = false; }
}
function schedulePoll() {
  clearTimeout(timer);
  if (!stopped) timer = setTimeout(async () => { if (!document.hidden) await loadStatus(); schedulePoll(); }, busy.value ? 1500 : 15000);
}
async function refresh() {
  if (refreshing.value) return;
  refreshing.value = true; loadError.value = '';
  try {
    const [preview] = await Promise.all([backupApi.preview(), loadStatus()]);
    if (!stopped) info.value = preview;
  } catch (e) { if (!stopped) loadError.value = errorText(e); }
  finally { loading.value = false; refreshing.value = false; schedulePoll(); }
}
async function start() {
  if (busy.value) return;
  starting.value = true;
  try {
    const job = await backupApi.start();
    if (status.value) status.value = { ...status.value, current: job };
    await loadStatus(); message.success(t('backup.started'));
  } catch (e) { message.error(errorText(e)); }
  finally { starting.value = false; schedulePoll(); }
}
// ── 自动备份 ──
const schedule = ref<BackupSchedule | null>(null);
const savingSchedule = ref(false);
/** 正在编辑时不被轮询结果覆盖 */
const scheduleDirty = computed(() => Boolean(schedule.value && status.value && JSON.stringify(schedule.value) !== JSON.stringify(status.value.schedule)));
watch(() => status.value?.schedule, (next, before) => {
  if (next && (!schedule.value || JSON.stringify(schedule.value) === JSON.stringify(before))) schedule.value = { ...next };
});
async function saveSchedule() {
  if (!schedule.value) return;
  savingSchedule.value = true;
  try {
    const saved = await backupApi.saveSchedule(schedule.value);
    schedule.value = { ...saved };
    if (status.value) status.value = { ...status.value, schedule: saved };
    message.success(t(saved.enabled ? 'backup.schedule.savedOn' : 'backup.schedule.savedOff'));
  } catch (e) { message.error(errorText(e)); }
  finally { savingSchedule.value = false; }
}
onMounted(refresh);
onUnmounted(() => { stopped = true; clearTimeout(timer); });
</script>

<template>
  <div class="page">
    <div class="bar">
      <h2>{{ t('backup.title') }}</h2>
      <NSpace>
        <RefreshButton :loading="refreshing" :label="t('backup.refreshLabel')" @click="refresh" />
        <NButton type="primary" :loading="starting" :disabled="loading || busy || !status" @click="start">{{ busy ? t('backup.inProgress') : t('backup.create') }}</NButton>
      </NSpace>
    </div>
    <NAlert v-if="loadError || statusError" type="error" :bordered="false">{{ info || status ? t('backup.errorKept', { error: loadError || statusError }) : loadError || statusError }}</NAlert>
    <NSpin :show="loading">
      <NCard v-if="current" class="card" :bordered="false">
        <div class="head"><h3>{{ backupStateLabel(current.state) }}</h3><span class="muted">{{ localTime(current.createdAt) }}</span></div>
        <div v-if="current.state !== 'failed' && progress !== null" class="progress-row">
          <NProgress type="line" :percentage="progress" :processing="busy" :show-indicator="false" />
          <span>{{ progress }}%</span>
        </div>
        <p v-if="busy" class="hint">{{ t('backup.progress', { files: current.files, size: humanSize(current.bytes) }) }}</p>
        <NAlert v-if="current.state === 'failed'" type="error" :bordered="false">{{ t('backup.failedKept', { error: current.error ?? '' }) }}</NAlert>
      </NCard>
      <NCard class="card" :bordered="false">
        <div class="head"><h3>{{ t('backup.latest.title') }}</h3>
          <NButton v-if="latest?.result" type="primary" secondary tag="a" :href="backupApi.downloadUrl(latest.id)" download>{{ t('backup.latest.download') }}</NButton>
        </div>
        <p v-if="!latest?.result" class="hint">{{ t('backup.latest.none') }}</p>
        <template v-else>
          <div class="kv">
            <div><span class="lb">{{ t('backup.latest.completedAt') }}</span><strong>{{ localTime(latest.completedAt) }}</strong></div>
            <div><span class="lb">{{ t('backup.latest.size') }}</span><strong>{{ humanSize(latest.result.archiveBytes) }}</strong></div>
            <div><span class="lb">{{ t('backup.latest.files') }}</span><strong>{{ t('backup.fileCount', { count: latest.result.files }) }}</strong></div>
            <div><span class="lb">{{ t('backup.latest.schemaVersion') }}</span><strong>v{{ latest.result.manifest.schemaVersion }}</strong></div>
          </div>
          <details class="detail"><summary>{{ t('backup.latest.verification') }}</summary><p>{{ t('backup.latest.verified') }}</p>
            <p>{{ t('backup.latest.keyFingerprint') }} <code>{{ latest.result.manifest.masterKeyFingerprint }}</code></p>
            <p>SHA-256 <code class="digest">{{ latest.result.sha256 }}</code></p>
          </details>
        </template>
        <template v-if="history.length > 1">
          <h4>{{ t('backup.history.title') }}</h4>
          <div v-for="job in history" :key="job.id" class="history-row">
            <span>{{ localTime(job.completedAt) }}</span>
            <NTag size="small" :bordered="false">{{ job.actor === 'system' ? t('backup.history.auto') : job.actor }}</NTag>
            <span class="muted">{{ humanSize(job.result?.archiveBytes) }}</span>
            <NButton size="tiny" tag="a" :href="backupApi.downloadUrl(job.id)" download>{{ t('common.download') }}</NButton>
          </div>
        </template>
        <p class="hint">{{ t('backup.latest.retention') }}</p>
      </NCard>
      <NCard v-if="schedule" class="card" :bordered="false">
        <div class="head"><h3>{{ t('backup.schedule.title') }}</h3>
          <NSwitch v-model:value="schedule.enabled" :disabled="savingSchedule" :aria-label="t('backup.schedule.title')" /></div>
        <div class="schedule">
          <label><span class="lb">{{ t('backup.schedule.time') }}</span>
            <NTimePicker v-model:formatted-value="schedule.time" value-format="HH:mm" format="HH:mm" :clearable="false" :disabled="savingSchedule || !schedule.enabled" /></label>
          <label><span class="lb">{{ t('backup.schedule.keep') }}</span>
            <NInputNumber v-model:value="schedule.keep" :min="1" :max="30" :precision="0" :disabled="savingSchedule" /></label>
          <NButton type="primary" secondary :loading="savingSchedule" :disabled="!scheduleDirty || !schedule.keep" @click="saveSchedule">{{ t('common.save') }}</NButton>
        </div>
        <p class="hint">{{ t('backup.schedule.hint') }}</p>
      </NCard>
      <NCard class="card" :bordered="false">
        <div class="head"><h3>{{ t('backup.scope.title') }}</h3><NTag size="small" :bordered="false">{{ t('backup.scope.estimate') }}</NTag></div>
        <div class="kv">
          <div><span class="lb">{{ t('backup.scope.files') }}</span><strong>{{ info ? t('backup.fileCount', { count: info.files }) : '—' }}</strong></div>
          <div><span class="lb">{{ t('backup.scope.contentSize') }}</span><strong>{{ info ? humanSize(info.bytes) : '—' }}</strong></div>
          <div><span class="lb">{{ t('backup.scope.instances') }}</span><strong>{{ info?.manifest.instances.length ?? '—' }}</strong></div>
          <div><span class="lb">{{ t('backup.scope.originalKeyFingerprint') }}</span><code>{{ info?.manifest.masterKeyFingerprint ?? '—' }}</code></div>
        </div>
        <p class="hint">{{ t('backup.scope.hint') }}</p>
        <NSpace v-if="info?.manifest.instances.length" :size="8" style="flex-wrap:wrap"><NTag v-for="instance in info.manifest.instances" :key="instance.id" :bordered="false" size="small">{{ instance.name }} · {{ instance.id }}</NTag></NSpace>
        <NAlert type="warning" :bordered="false" style="margin-top:14px">{{ t('backup.scope.consistency') }}</NAlert>
      </NCard>
      <NCard class="card" :bordered="false">
        <h3>{{ t('backup.recovery.title') }}</h3>
        <div class="scope-grid">
          <div><h4>{{ t('backup.recovery.included') }}</h4><ul><li v-for="key in INCLUDED" :key="key">{{ t(key) }}</li></ul></div>
          <div><h4>{{ t('backup.recovery.separate') }}</h4><ul><li v-for="key in SEPARATE" :key="key">{{ t(key) }}</li></ul></div>
        </div>
        <NAlert type="info" :bordered="false">{{ t('backup.recovery.masterKey') }}</NAlert>
        <details class="detail"><summary>{{ t('backup.recovery.steps') }}</summary>
          <ol class="steps"><li v-for="key in STEPS" :key="key">{{ t(key) }}</li></ol>
          <p class="hint">{{ t('backup.recovery.stepsHint') }}</p>
          <pre class="cmd">docker compose run --rm --no-deps \
  --volume "/absolute/backup.tle-backup:/restore/input.tle-backup:ro" \
  --entrypoint node manager \
  dist/index.js restore /restore/input.tle-backup --check</pre>
          <p class="hint"><I18nText k="backup.recovery.checkHint"><template #flag><code>--check</code></template></I18nText></p>
          <pre class="cmd">docker compose run --rm --no-deps --entrypoint node manager \
  dist/index.js restore --recover</pre>
          <NAlert type="warning" :bordered="false">{{ t('backup.recovery.warning') }}</NAlert>
        </details>
      </NCard>
    </NSpin>
  </div>
</template>

<style scoped>
.page { display:flex; flex-direction:column; gap:18px; }
.bar,.head { display:flex; align-items:center; justify-content:space-between; gap:14px; }
h2 { margin:0 0 4px; font-size:var(--fs-xl); } h3 { margin:0; font-size:var(--fs-lg); } h4 { margin:16px 0 6px; font-size:var(--fs-sm); }
.muted,.lb { color:var(--muted); font-size:var(--fs-xs); }
.card { border-radius:var(--r); box-shadow:var(--shadow); margin-bottom:16px; }
.head { margin-bottom:18px; }
.progress-row { display:flex; align-items:center; gap:12px; } .progress-row>span { white-space:nowrap; font-size:var(--fs-sm); }
.kv { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:18px; }
.kv>div { display:flex; flex-direction:column; gap:6px; } strong { font-size:var(--fs-lg); }
.hint,.detail,.scope-grid,.steps { font-size:var(--fs-sm); line-height:1.7; color:var(--text-2); }
.hint { color:var(--muted); } .scope-grid { display:grid; grid-template-columns:1fr 1fr; gap:20px; }
ul,.steps { padding-left:20px; } li { margin-bottom:6px; }
.detail { margin-top:18px; padding:12px; border:1px solid var(--border); border-radius:var(--rs); }
summary { cursor:pointer; font-weight:600; } .digest { overflow-wrap:anywhere; }
.history-row { display:flex; align-items:center; flex-wrap:wrap; gap:4px 12px; padding:8px 0; border-bottom:1px solid var(--border); font-size:var(--fs-sm); }
.history-row .n-button { margin-left:auto; }
.schedule { display:flex; align-items:flex-end; flex-wrap:wrap; gap:18px; }
.schedule label { display:flex; flex-direction:column; gap:6px; width:160px; }
.cmd { white-space:pre-wrap; overflow-wrap:anywhere; padding:12px; background:var(--grey100); border-radius:var(--rs); font-size:var(--fs-xs); }
@media(max-width:600px) { .scope-grid { grid-template-columns:1fr; gap:0; } .bar { align-items:flex-start; flex-wrap:wrap; } }
</style>
