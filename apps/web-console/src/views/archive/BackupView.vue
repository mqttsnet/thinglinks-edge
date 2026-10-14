<script setup lang="ts">
import { computed, ref, onMounted, onUnmounted } from 'vue';
import { NButton, NCard, NSpin, NAlert, NSpace, NTag, NProgress, useMessage } from 'naive-ui';
import { ApiError } from '../../api/client';
import { backupApi, type BackupStatus } from '../../api/backup-api';
import type { BackupInspect } from '../../api/types';
import RefreshButton from '../../components/RefreshButton.vue';
import { backupProgress, backupRunning, backupStateLabel } from './backup-view-model';

const message = useMessage();
const loading = ref(true), starting = ref(false), refreshing = ref(false);
const info = ref<BackupInspect | null>(null), status = ref<BackupStatus | null>(null);
const loadError = ref(''), statusError = ref('');
const current = computed(() => status.value?.current), latest = computed(() => status.value?.latest);
const busy = computed(() => starting.value || backupRunning(current.value?.state));
const progress = computed(() => current.value ? backupProgress(current.value) : null);
let timer: ReturnType<typeof setTimeout> | undefined;
let stopped = false, polling = false;
const localTime = (iso?: string | null) => iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '—';
const humanSize = (bytes = 0) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB`
  : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
const errorText = (e: unknown) => e instanceof Error ? e.message : '暂时无法读取，请重试';
async function loadStatus() {
  if (polling || stopped) return;
  polling = true;
  try { const result = await backupApi.status(); if (!stopped) { status.value = result; statusError.value = ''; } }
  catch (e) { if (!stopped) statusError.value = errorText(e); if (e instanceof ApiError && e.status === 401) stopped = true; }
  finally { polling = false; }
}
function schedule() {
  clearTimeout(timer);
  if (!stopped) timer = setTimeout(async () => { if (!document.hidden) await loadStatus(); schedule(); }, busy.value ? 1500 : 15000);
}
async function refresh() {
  if (refreshing.value) return;
  refreshing.value = true; loadError.value = '';
  try {
    const [preview] = await Promise.all([backupApi.preview(), loadStatus()]);
    if (!stopped) info.value = preview;
  } catch (e) { if (!stopped) loadError.value = errorText(e); }
  finally { loading.value = false; refreshing.value = false; schedule(); }
}
async function start() {
  if (busy.value) return;
  starting.value = true;
  try {
    const job = await backupApi.start();
    if (status.value) status.value = { ...status.value, current: job };
    await loadStatus(); message.success('备份任务已创建，可以离开页面，稍后返回下载');
  } catch (e) { message.error(errorText(e)); }
  finally { starting.value = false; schedule(); }
}
onMounted(refresh);
onUnmounted(() => { stopped = true; clearTimeout(timer); });
</script>

<template>
  <div class="page">
    <div class="bar">
      <div><h2>备份与恢复</h2><p class="sub">后台生成、完整校验，再下载保管</p></div>
      <NSpace>
        <RefreshButton :loading="refreshing" label="刷新备份内容" @click="refresh" />
        <NButton type="primary" :loading="starting" :disabled="loading || busy || !status" @click="start">{{ busy ? '备份进行中' : '创建备份' }}</NButton>
      </NSpace>
    </div>
    <NAlert v-if="loadError || statusError" type="error" :bordered="false">{{ loadError || statusError }}<span v-if="info || status">；保留上次读取的信息。</span></NAlert>
    <NSpin :show="loading">
      <NCard v-if="current" class="card" :bordered="false">
        <div class="head"><h3>{{ backupStateLabel(current.state) }}</h3><span class="muted">{{ localTime(current.createdAt) }}</span></div>
        <div v-if="current.state !== 'failed' && progress !== null" class="progress-row">
          <NProgress type="line" :percentage="progress" :processing="busy" :show-indicator="false" />
          <span>{{ progress }}%</span>
        </div>
        <p v-if="busy" class="hint">已处理 {{ current.files }} 个文件 · {{ humanSize(current.bytes) }}。任务在后台运行，关闭页面不会取消。</p>
        <NAlert v-if="current.state === 'failed'" type="error" :bordered="false">{{ current.error }}。最近一次成功备份仍保留。</NAlert>
      </NCard>
      <NCard class="card" :bordered="false">
        <div class="head"><h3>最近一次校验成功</h3>
          <NButton v-if="latest?.result" type="primary" secondary tag="a" :href="backupApi.downloadUrl(latest.id)" download>下载备份</NButton>
        </div>
        <p v-if="!latest?.result" class="hint">尚无校验成功的备份。创建后将在这里显示下载入口和校验结果。</p>
        <template v-else>
          <div class="kv">
            <div><span class="lb">完成时间</span><strong>{{ localTime(latest.completedAt) }}</strong></div>
            <div><span class="lb">备份大小</span><strong>{{ humanSize(latest.result.archiveBytes) }}</strong></div>
            <div><span class="lb">包含文件</span><strong>{{ latest.result.files }} 个</strong></div>
            <div><span class="lb">数据库版本</span><strong>v{{ latest.result.manifest.schemaVersion }}</strong></div>
          </div>
          <details class="detail"><summary>校验信息</summary><p>认证加密及归档结构校验已通过。下载前会再次核对文件摘要。</p>
            <p>密钥指纹 <code>{{ latest.result.manifest.masterKeyFingerprint }}</code></p>
            <p>SHA-256 <code class="digest">{{ latest.result.sha256 }}</code></p>
          </details>
        </template>
        <p class="hint">{{ status?.scope.retention }}</p>
      </NCard>
      <NCard class="card" :bordered="false">
        <div class="head"><h3>当前备份范围</h3><NTag size="small" :bordered="false">清点估算</NTag></div>
        <div class="kv">
          <div><span class="lb">文件数</span><strong>{{ info ? `${info.files} 个` : '—' }}</strong></div>
          <div><span class="lb">预计内容大小</span><strong>{{ info ? humanSize(info.bytes) : '—' }}</strong></div>
          <div><span class="lb">实例数</span><strong>{{ info?.manifest.instances.length ?? '—' }}</strong></div>
          <div><span class="lb">原密钥指纹</span><code>{{ info?.manifest.masterKeyFingerprint ?? '—' }}</code></div>
        </div>
        <p class="hint">刷新只清点文件元数据，不生成备份；最终内容和大小以校验完成的归档为准。</p>
        <NSpace v-if="info?.manifest.instances.length" :size="8" style="flex-wrap:wrap"><NTag v-for="instance in info.manifest.instances" :key="instance.id" :bordered="false" size="small">{{ instance.name }} · {{ instance.id }}</NTag></NSpace>
        <NAlert type="warning" :bordered="false" style="margin-top:14px">{{ status?.scope.consistency }}</NAlert>
      </NCard>
      <NCard class="card" :bordered="false">
        <h3>灾备准备</h3>
        <div class="scope-grid">
          <div><h4>本备份包含</h4><ul><li v-for="item in status?.scope.included" :key="item">{{ item }}</li></ul></div>
          <div><h4>需要另外保管</h4><ul><li v-for="item in status?.scope.separate" :key="item">{{ item }}</li></ul></div>
        </div>
        <NAlert type="info" :bordered="false">主密钥不在备份包内。密钥丢失将无法解密；下载的备份仍需按敏感资料保管。</NAlert>
        <details class="detail"><summary>查看离线校验与恢复步骤</summary>
          <ol class="steps"><li v-for="item in status?.scope.restore" :key="item">{{ item }}</li></ol>
          <p class="hint">使用原部署的 Compose、数据根和密钥配置。以下路径需替换为宿主机上的实际备份文件。</p>
          <pre class="cmd">docker compose run --rm --no-deps \
  --volume "/absolute/backup.tle-backup:/restore/input.tle-backup:ro" \
  --entrypoint node manager \
  dist/index.js restore /restore/input.tle-backup --check</pre>
          <p class="hint">只读预检通过并确认停机范围后，去掉 <code>--check</code> 执行正式恢复。仅停止 Manager 不会停止独立实例。</p>
          <pre class="cmd">docker compose run --rm --no-deps --entrypoint node manager \
  dist/index.js restore --recover</pre>
          <NAlert type="warning" :bordered="false">恢复会替换数据库和整个实例目录。中断时保持停机并执行上方 recover 命令；不要删除恢复事务目录绕过检查。</NAlert>
        </details>
      </NCard>
    </NSpin>
  </div>
</template>

<style scoped>
.page { display:flex; flex-direction:column; gap:18px; }
.bar,.head { display:flex; align-items:center; justify-content:space-between; gap:14px; }
h2 { margin:0 0 4px; font-size:20px; } h3 { margin:0; font-size:15px; } h4 { margin:16px 0 6px; font-size:13px; }
.sub,.muted,.lb { color:var(--muted); font-size:12px; } .sub { margin:0; }
.card { border-radius:var(--r); box-shadow:var(--shadow); margin-bottom:16px; }
.head { margin-bottom:18px; }
.progress-row { display:flex; align-items:center; gap:12px; } .progress-row>span { white-space:nowrap; font-size:13px; }
.kv { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:18px; }
.kv>div { display:flex; flex-direction:column; gap:6px; } strong { font-size:16px; }
.hint,.detail,.scope-grid,.steps { font-size:13px; line-height:1.7; color:var(--text-2); }
.hint { color:var(--muted); } .scope-grid { display:grid; grid-template-columns:1fr 1fr; gap:20px; }
ul,.steps { padding-left:20px; } li { margin-bottom:6px; }
.detail { margin-top:18px; padding:12px; border:1px solid var(--border); border-radius:var(--rs); }
summary { cursor:pointer; font-weight:600; } .digest { overflow-wrap:anywhere; }
.cmd { white-space:pre-wrap; overflow-wrap:anywhere; padding:12px; background:var(--grey100); border-radius:var(--rs); font-size:12px; }
@media(max-width:600px) { .scope-grid { grid-template-columns:1fr; gap:0; } .bar { align-items:flex-start; flex-wrap:wrap; } }
</style>
