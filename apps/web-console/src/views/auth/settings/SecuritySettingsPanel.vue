<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { NButton, NCard, NForm, NFormItem, NInputNumber, NSwitch, NSpace, NAlert, NSpin, useMessage, useDialog } from 'naive-ui';
import { api, ApiError } from '../../../api/client';
import type { SystemSettings } from '../../../api/types';
import { SecurityDraft } from './security-draft';
import FieldHelp from '../../../components/FieldHelp.vue';
import RefreshButton from '../../../components/RefreshButton.vue';
import TotpSettingsCard from './TotpSettingsCard.vue';

const message = useMessage(); const dialog = useDialog();
const draft = reactive(new SecurityDraft());
const loading = ref(false); const saving = ref(false); const error = ref(''); const canManage = ref(false);
const skewSec = ref<number | null>(null); const mfaEnabled = ref(false);
const updatedAt = computed(() => draft.latest?.updatedAt ?? '');
const updatedBy = computed(() => draft.latest?.updatedBy ?? '');
const totpCard = ref<InstanceType<typeof TotpSettingsCard> | null>(null);
const sensitive = ref(false);
const reauth = ref(false);
const dbTime = (value: string) => new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`).toLocaleString();
const displayValue = (value: unknown) => typeof value === 'boolean' ? (value ? '开启' : '关闭') : String(value);

async function refresh() {
  if (loading.value || saving.value) return;
  loading.value = true; error.value = '';
  try {
    const start = Date.now(); const result = await api.settings();
    skewSec.value = Math.round((start + (Date.now() - start) / 2 - Date.parse(result.serverTime)) / 1000);
    canManage.value = result.canManage; draft.receive(result.settings);
  } catch (e) { error.value = e instanceof Error ? e.message : '安全策略加载失败'; }
  finally { loading.value = false; }
}
async function refreshAll() { await Promise.all([refresh(), totpCard.value?.refresh()]); }
async function save() {
  if (!draft.baseline || !draft.dirty || draft.hasConflict || saving.value) return;
  saving.value = true;
  try {
    const result = await api.saveSettings({ ...draft.form, expectedRevision: draft.baseline.revision });
    draft.latest = result.settings; draft.discard();
    message.success('安全策略已保存，立即生效');
    await totpCard.value?.refresh();
  } catch (e) {
    if (e instanceof ApiError && e.status === 409 && typeof e.payload === 'object' && e.payload !== null && 'current' in e.payload) {
      draft.receive(e.payload.current as SystemSettings);
    }
    message.error(e instanceof Error ? e.message : '保存失败，请重试');
  } finally { saving.value = false; }
}
function discard() {
  dialog.warning({ title: '放弃安全策略草稿？', content: '当前未保存的修改将被最新配置替换。',
    positiveText: '放弃草稿并载入', negativeText: '继续编辑', onPositiveClick: () => { draft.discard(); } });
}
const needsLeaveConfirmation = computed(() => !reauth.value && (draft.dirty || sensitive.value));
const beforeUnload = (event: BeforeUnloadEvent) => { if (needsLeaveConfirmation.value) { event.preventDefault(); event.returnValue = ''; } };
onBeforeRouteLeave(() => !needsLeaveConfirmation.value || new Promise<boolean>(resolve => {
  dialog.warning({ title: '离开系统设置？', content: sensitive.value ? '两步验证设置或恢复码尚未确认保存，离开后无法再次查看。' : '安全策略还有未保存的修改，离开后会丢失。',
    positiveText: '确认离开', negativeText: '继续编辑', onPositiveClick: () => resolve(true),
    onNegativeClick: () => resolve(false), onClose: () => resolve(false), onMaskClick: () => resolve(false) });
}));
onMounted(() => { void refresh(); window.addEventListener('beforeunload', beforeUnload); });
onUnmounted(() => window.removeEventListener('beforeunload', beforeUnload));
</script>

<template>
  <div class="panel">
    <div class="panel-bar"><span class="muted">管理登录策略与自己的两步验证</span><RefreshButton :loading="loading" :disabled="saving" @click="refreshAll" /></div>
    <TotpSettingsCard ref="totpCard" :skew-sec="skewSec" @enabled="mfaEnabled = $event" @sensitive="sensitive = $event" @reauth="reauth = true" />
    <NAlert v-if="error" type="error" :bordered="false" style="margin-bottom:14px">{{ error }}。已有草稿已保留，请点击刷新重试。</NAlert>
    <NAlert v-if="draft.hasConflict" type="warning" :bordered="false" style="margin-bottom:14px">
      <b>服务器上的设置已发生变化，当前草稿未被覆盖。</b>
      <table class="conflict-table"><thead><tr><th>设置项</th><th>原配置</th><th>最新配置</th><th>我的草稿</th></tr></thead>
        <tbody><tr v-for="item in draft.conflicts" :key="item.key"><td>{{ item.label }}</td><td>{{ displayValue(item.before) }}</td><td>{{ displayValue(item.latest) }}</td><td>{{ displayValue(item.draft) }}</td></tr></tbody></table>
      <NSpace><NButton size="small" @click="draft.rebase()">已核对，保留我的修改</NButton><NButton size="small" @click="discard">放弃草稿并载入最新</NButton></NSpace>
      <p class="muted sm">保留修改只合并你编辑过的字段，其余使用最新配置；请核对后再次保存。</p>
    </NAlert>
    <NSpin :show="loading && !draft.baseline">
      <!-- 第二屏：安全策略。管理员可改，其他人只读 -->
      <NCard class="card" title="安全策略" :bordered="false">
        <NAlert v-if="draft.baseline && !canManage" type="info" :bordered="false" style="margin-bottom:14px">
          这几项只有管理员能改。列在这里是让你知道当前规则 ——
          「怎么突然被退出登录了」多半就是会话超时到了。
        </NAlert>

        <NAlert v-if="draft.dirty" type="info" :bordered="false" style="margin-bottom:14px">有未保存的修改。刷新会保留当前草稿；保存后立即生效，无需重启实例。</NAlert>
        <NAlert v-if="!draft.baseline" :type="error ? 'error' : 'info'" :bordered="false">{{ loading ? '正在读取已保存的安全策略…' : '尚未取得安全策略，请刷新后重试。' }}</NAlert>
        <NForm v-else label-placement="top" :disabled="!canManage || saving || Boolean(error)">
          <NSpace :size="14">
            <NFormItem style="flex:1;min-width:260px">
              <template #label>
                会话空闲上限
                <FieldHelp>
                  <p>多久没有任何操作就自动退出登录。默认 480 分钟（8 小时）。</p>
                  <p>值班室长期开着页面的现场可以放大；工控机放在车间、谁都能碰的，
                    应当压到 30 分钟以内。</p>
                </FieldHelp>
              </template>
              <NInputNumber v-model:value="draft.form.sessionIdleMin" :min="5" :max="43200">
                <template #suffix>分钟</template>
              </NInputNumber>
            </NFormItem>
            <NFormItem style="flex:1;min-width:260px">
              <template #label>
                升级检查
                <FieldHelp>
                  <p>关掉后<b>不再向外发起任何版本检查请求</b>。</p>
                  <p>工业现场对「设备自己往外连」很敏感，出了事要能立刻停掉，
                    而不是去改部署文件再重启一遍。</p>
                </FieldHelp>
              </template>
              <NSwitch v-model:value="draft.form.updateCheckEnabled" />
            </NFormItem>
          </NSpace>

          <NSpace :size="14">
            <NFormItem style="flex:1;min-width:260px">
              <template #label>
                登录失败锁定次数
                <FieldHelp>
                  <p>同一「来源 IP + 用户名」连续失败这么多次后锁定。默认 5 次。</p>
                  <p>计数分摊到来源 IP 上，所以别人对着你的账号乱试，
                    锁住的是他自己那条路，不是你。</p>
                </FieldHelp>
              </template>
              <NInputNumber v-model:value="draft.form.loginMaxFailures" :min="3" :max="20">
                <template #suffix>次</template>
              </NInputNumber>
            </NFormItem>
            <NFormItem style="flex:1;min-width:260px">
              <template #label>
                锁定时长
                <FieldHelp><p>锁定多久后自动解除，期间正确口令也会被拒。默认 5 分钟。</p></FieldHelp>
              </template>
              <NInputNumber v-model:value="draft.form.loginLockMin" :min="1" :max="1440">
                <template #suffix>分钟</template>
              </NInputNumber>
            </NFormItem>
          </NSpace>

          <NFormItem>
            <template #label>
              强制全员两步验证
              <FieldHelp>
                <p>开启后，没绑定的人登录仍能进来，但<b>除了绑定页什么都做不了</b> ——
                  不发会话是做不到的，绑定本身就需要一个已登录的身份。</p>
                <p class="fh-warn">开之前先确认现场的盒子已经对时。TOTP 完全靠时钟，
                  盒子时间偏了会让所有人的验证码一起失效。</p>
                <p>有人手机丢了、恢复码也用光时，管理员可以在「用户与权限」里强制解绑。</p>
              </FieldHelp>
            </template>
            <NSwitch v-model:value="draft.form.require2fa" />
          </NFormItem>

          <NAlert v-if="draft.form.require2fa && !mfaEnabled" type="warning" :bordered="false">
            你自己还没有绑定两步验证。保存后你会被要求先完成绑定才能继续操作 ——
            建议先在上面绑好再开这个开关。
          </NAlert>
        </NForm>

        <template v-if="canManage" #footer>
          <NSpace justify="space-between" align="center">
            <span class="muted sm">
              {{ updatedAt ? `上次修改 ${dbTime(updatedAt)} · ${updatedBy}` : '尚未修改过' }}
            </span>
            <NButton type="primary" :loading="saving" :disabled="!draft.dirty || draft.hasConflict || Boolean(error)" @click="save">保存并立即生效</NButton>
          </NSpace>
        </template>
      </NCard>

    </NSpin>
  </div>
</template>
<style scoped>
.panel-bar { display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; gap:12px; }
.card { border-radius:var(--r); box-shadow:var(--shadow); margin-bottom:16px; }
.muted { color:var(--muted); } .sm { font-size:12px; }
.conflict-table { width:100%; text-align:left; margin:12px 0; border-collapse:collapse; }
.conflict-table th, .conflict-table td { padding:6px; border-bottom:1px solid var(--border); }
</style>
