<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue';
import { useRouter } from 'vue-router';
import { NAlert, NButton, NCard, NFormItem, NInput, NSpace, NTag, useMessage } from 'naive-ui';
import { api } from '../../../api/client';
import type { TotpStatus, TotpSetup } from '../../../api/types';
import RefreshButton from '../../../components/RefreshButton.vue';

const props = defineProps<{ skewSec: number | null }>();
const emit = defineEmits<{ enabled: [value: boolean]; sensitive: [value: boolean]; reauth: [] }>();
const router = useRouter(); const message = useMessage();
const status = ref<TotpStatus | null>(null); const loading = ref(false); const busy = ref(false); const error = ref('');
const setup = ref<TotpSetup | null>(null); const enrollCode = ref(''); const codes = ref<string[]>([]);
const action = ref<'rotate' | 'disable' | null>(null); const password = ref(''); const proof = ref('');
const skewBad = computed(() => props.skewSec !== null && Math.abs(props.skewSec) > 30);
const hasSensitive = computed(() => Boolean(setup.value || codes.value.length || password.value || proof.value));
watch(hasSensitive, value => emit('sensitive', value));

async function refresh() {
  if (loading.value) return;
  loading.value = true; error.value = '';
  try { status.value = await api.totpStatus(); emit('enabled', status.value.enabled); }
  catch (e) { status.value = null; emit('enabled', false); error.value = e instanceof Error ? e.message : '两步验证状态读取失败'; }
  finally { loading.value = false; }
}
onMounted(refresh); defineExpose({ refresh });

async function beginEnroll() {
  busy.value = true;
  try { setup.value = await api.totpSetup(); enrollCode.value = ''; }
  catch (e) { message.error(e instanceof Error ? e.message : '无法开始绑定'); }
  finally { busy.value = false; }
}
async function confirmEnroll() {
  busy.value = true;
  try {
    codes.value = (await api.totpConfirm(enrollCode.value)).codes; setup.value = null; enrollCode.value = '';
    message.success('两步验证已开启，请保存恢复码'); await refresh();
  } catch (e) { message.error(e instanceof Error ? e.message : '绑定失败'); }
  finally { busy.value = false; }
}
function chooseAction(value: 'rotate' | 'disable' | null) { action.value = value; password.value = ''; proof.value = ''; }
async function confirmAction() {
  if (!action.value || !password.value || (action.value === 'rotate' && !proof.value)) return;
  busy.value = true;
  try {
    if (action.value === 'rotate') {
      codes.value = (await api.totpRotateRecovery(password.value, proof.value)).codes;
      chooseAction(null); message.success('恢复码已换新，旧恢复码已全部失效'); await refresh();
    } else {
      await api.totpDisable(password.value); codes.value = []; setup.value = null; chooseAction(null);
      emit('reauth'); message.success('两步验证已关闭，请重新登录'); await router.replace({ name: 'login' });
    }
  } catch (e) { message.error(e instanceof Error ? e.message : '操作失败'); }
  finally { busy.value = false; }
}
async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text); message.success('已复制，请妥善保存'); }
  catch { message.warning('浏览器不允许复制，请手动选中保存'); }
}
</script>

<template>
  <NCard class="card" title="我的两步验证" :bordered="false">
    <template #header-extra><RefreshButton label="刷新验证状态" :loading="loading" :disabled="busy" @click="refresh" /></template>
    <div class="status">
      <NTag :type="error ? 'warning' : status?.enabled ? 'success' : 'default'" :bordered="false">
        {{ loading ? '读取中' : error ? '状态未知' : status?.enabled ? '已开启' : status ? '未开启' : '尚未加载' }}
      </NTag>
      <span v-if="status?.enabled" class="muted">剩余恢复码 {{ status.recoveryLeft }} 条</span>
      <span v-else-if="status?.required" class="muted">系统要求全员开启</span>
      <NSpace v-if="status && !loading && !error" class="actions">
        <NButton v-if="!status.enabled && !setup" size="small" type="primary" :loading="busy" @click="beginEnroll">开始绑定</NButton>
        <NButton v-if="status.enabled" size="small" :disabled="busy || codes.length > 0" @click="chooseAction('rotate')">换新恢复码</NButton>
        <NButton v-if="status.enabled && !status.required" size="small" type="error" :disabled="busy" @click="chooseAction('disable')">关闭两步验证</NButton>
      </NSpace>
    </div>
    <NAlert v-if="error" type="error" :bordered="false" class="space">{{ error }}。无法确定当前状态，操作已暂停，请刷新重试。</NAlert>
    <NAlert v-if="status?.enabled && status.recoveryLeft <= 2" type="warning" :bordered="false" class="space">
      恢复码只剩 {{ status.recoveryLeft }} 条。请使用“换新恢复码”生成一批新码，无需关闭两步验证。
    </NAlert>
    <NAlert v-if="skewBad" type="warning" :bordered="false" class="space">
      浏览器与服务端时间相差约 {{ skewSec }} 秒，可能导致验证码失效。请由维护人员检查时间同步后再绑定。
    </NAlert>
    <div v-if="setup" class="section">
      <p class="muted">在验证器 App 中手动添加账号，填入以下密钥，再输入生成的 6 位验证码。</p>
      <NFormItem label="绑定密钥"><NSpace align="center"><code class="mono">{{ setup.grouped }}</code><NButton size="small" @click="copyText(setup.secret)">复制密钥</NButton></NSpace></NFormItem>
      <NFormItem label="验证码"><NInput v-model:value="enrollCode" placeholder="6 位数字" inputmode="numeric" :disabled="busy || !status || loading" maxlength="6" style="max-width:220px" @keyup.enter="confirmEnroll" /></NFormItem>
      <NSpace><NButton type="primary" :loading="busy" :disabled="!status || loading || !/^\d{6}$/.test(enrollCode)" @click="confirmEnroll">确认开启</NButton><NButton :disabled="busy" @click="setup = null; enrollCode = ''">取消</NButton></NSpace>
    </div>
    <div v-if="action" class="section">
      <NAlert :type="action === 'rotate' ? 'warning' : 'error'" :bordered="false">
        {{ action === 'rotate' ? '换新后，旧恢复码全部立即失效。请输入当前口令和验证器的新验证码，或一条未使用的恢复码。' : '关闭后将退出当前登录，其他会话也会失效。系统设置中未保存的草稿将丢失。请输入当前口令确认。' }}
      </NAlert>
      <NFormItem label="当前口令" class="space"><NInput v-model:value="password" type="password" autocomplete="current-password" show-password-on="click" :disabled="busy || !status || loading" style="max-width:360px" /></NFormItem>
      <NFormItem v-if="action === 'rotate'" label="验证码或恢复码"><NInput v-model:value="proof" autocomplete="one-time-code" :disabled="busy || !status || loading" placeholder="新验证码 / 未使用的恢复码" style="max-width:360px" /></NFormItem>
      <NSpace><NButton :type="action === 'disable' ? 'error' : 'primary'" :loading="busy" :disabled="!status || loading || !password || (action === 'rotate' && !proof)" @click="confirmAction">{{ action === 'rotate' ? '确认换新' : '关闭并退出登录' }}</NButton><NButton :disabled="busy" @click="chooseAction(null)">取消</NButton></NSpace>
    </div>
    <div v-if="codes.length" class="section">
      <NAlert type="success" :bordered="false"><b>请立即保存这 {{ codes.length }} 条恢复码</b>。它们只显示这一次，每条仅可使用一次。</NAlert>
      <div class="codes mono"><span v-for="code in codes" :key="code">{{ code }}</span></div>
      <NSpace><NButton size="small" @click="copyText(codes.join('\n'))">复制全部恢复码</NButton><NButton size="small" @click="codes = []">我已保存</NButton></NSpace>
    </div>
  </NCard>
</template>

<style scoped>
.card { border-radius:var(--r); box-shadow:var(--shadow); margin-bottom:16px; }
.status { display:flex; align-items:center; gap:10px; flex-wrap:wrap; } .actions { margin-left:auto; }
.muted { color:var(--muted); font-size:13px; } .space { margin-top:14px; }
.section { margin-top:16px; padding-top:16px; border-top:1px solid var(--border); }
.codes { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:8px 16px; margin:14px 0; }
code, .codes { user-select:all; letter-spacing:.06em; }
</style>
