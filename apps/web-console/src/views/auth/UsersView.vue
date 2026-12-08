<script setup lang="ts">
/**
 * 用户与权限（T4.4）。
 *
 * 两件事在同一页：**这个人是什么角色**（能不能建实例、能不能管用户），
 * 以及**他能碰哪几台实例**（授权矩阵）。分成两页会让人以为改了角色就够了 ——
 * 实际上运维给了角色不给授权，一台实例也看不见。
 *
 * 界面按权限隐藏按钮只是为了不让人点必然失败的东西，
 * 真正的拦截在 Manager 的 guard 里，这里少判一次也越不了权。
 */
import { ref, computed, onMounted, h } from 'vue';
import {
  NButton, NModal, NForm, NFormItem, NInput, NSelect, NSpin, NEmpty,
  NAlert, NTag, useMessage, useDialog,
} from 'naive-ui';
import { useRouter } from 'vue-router';
import { api, ApiError } from '../../api/client';
import type { UserRecord, GrantRecord, Instance, Role, GrantLevel } from '../../api/types';
import FieldHelp from '../../components/FieldHelp.vue';
import I18nText from '../../i18n/I18nText.ts';
import { t, formatTime, type Key } from '../../i18n/index.ts';
import { canResetTwoFactor } from './user-actions.ts';

const router = useRouter();
const message = useMessage();
const dialog = useDialog();

const users = ref<UserRecord[]>([]);
const grants = ref<GrantRecord[]>([]);
const instances = ref<Instance[]>([]);
const me = ref('');
const loading = ref(true);

const ROLE_KEYS: Record<string, Key> = {
  admin: 'users.roles.admin', operator: 'users.roles.operator', viewer: 'users.roles.viewer',
};
function roleText(role: string): string {
  const key = ROLE_KEYS[role];
  return key ? t(key) : role;
}
const roleOptions = computed(() => (['admin', 'operator', 'viewer'] as Role[])
  .map((r) => ({ label: roleText(r), value: r })));

/** 授权三态。「无」是真的没有权限，不是「默认可见」 */
const levelOptions = computed(() => [
  { label: t('users.levels.none'), value: 'none' },
  { label: t('users.levels.view'), value: 'view' },
  { label: t('users.levels.operate'), value: 'operate' },
]);

async function load(quiet = false) {
  try {
    const [u, list] = await Promise.all([api.users(), api.instances()]);
    users.value = u.users;
    grants.value = u.grants;
    instances.value = list.instances;
  } catch (e) {
    if (!quiet) message.error(e instanceof ApiError ? e.message : t('users.toast.loadFailed'));
  } finally { loading.value = false; }
}

onMounted(async () => {
  me.value = await api.me().then((r) => r.user.username).catch(() => '');
  await load();
});

/** 出现在矩阵里的只有非管理员：管理员本来就能访问全部实例，逐台勾选没有意义 */
const grantees = computed(() => users.value.filter((u) => u.role !== 'admin'));

function levelOf(username: string, instanceId: string): GrantLevel | 'none' {
  return grants.value.find((g) => g.username === username && g.instanceId === instanceId)?.level ?? 'none';
}

async function run(fn: () => Promise<unknown>, ok: string) {
  try {
    await fn();
    message.success(ok);
    await load(true);
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('common.operationFailed'));
  }
}

async function setLevel(username: string, instanceId: string, level: GrantLevel | 'none') {
  await run(
    () => (level === 'none'
      ? api.revokeInstance(username, instanceId)
      : api.grantInstance(username, instanceId, level)),
    level === 'none' ? t('users.toast.revoked') : t('users.toast.grantUpdated'),
  );
}

// ── 新建用户 ────────────────────────────────────────────

const showCreate = ref(false);
const form = ref<{ username: string; role: Role }>({ username: '', role: 'viewer' });
/** 一次性口令。**只在这里出现一次**，后端不留明文，关掉就查不回来了 */
const issued = ref<{ username: string; password: string } | null>(null);

function openCreate() {
  form.value = { username: '', role: 'viewer' };
  showCreate.value = true;
}

async function submitCreate() {
  try {
    const r = await api.createUser(form.value.username.trim(), form.value.role);
    showCreate.value = false;
    issued.value = { username: r.username, password: r.password };
    await load(true);
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('users.toast.createFailed'));
  }
}

async function copyPassword() {
  const p = issued.value?.password;
  if (!p) return;
  try {
    await navigator.clipboard.writeText(p);
    message.success(t('users.toast.passwordCopied'));
  } catch {
    // 非 HTTPS 或浏览器不给权限时会失败，如实说明而不是假装成功
    message.warning(t('users.toast.copyBlocked'));
  }
}

// ── 单个用户的操作 ───────────────────────────────────────

function confirmDisable(u: UserRecord) {
  dialog.warning({
    title: t(u.disabled ? 'users.disable.enableTitle' : 'users.disable.disableTitle', { username: u.username }),
    content: u.disabled
      ? t('users.disable.enableContent')
      : t('users.disable.disableContent'),
    positiveText: u.disabled ? t('common.enable') : t('common.disable'),
    negativeText: t('common.cancel'),
    onPositiveClick: () => run(() => api.setUserDisabled(u.username, !u.disabled),
                               u.disabled ? t('common.enabled') : t('common.disabled')),
  });
}

function confirmReset(u: UserRecord) {
  dialog.warning({
    title: t('users.reset.title', { username: u.username }),
    content: () => h('div', [
      h('p', t('users.reset.content')),
      h('p', { style: 'color: var(--warning)' }, t('users.reset.warning')),
    ]),
    positiveText: t('common.reset'), negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      try {
        const r = await api.resetUserPassword(u.username);
        issued.value = { username: r.username, password: r.password };
        await load(true);
      } catch (e) {
        message.error(e instanceof ApiError ? e.message : t('users.toast.resetFailed'));
      }
    },
  });
}

/** 强制解绑两步验证：手机丢了、恢复码也用光时的唯一出路，同时踢掉此人全部会话 */
function confirmResetTwoFactor(u: UserRecord) {
  dialog.warning({
    title: t('users.twoFactor.title', { username: u.username }),
    content: t('users.twoFactor.content'),
    positiveText: t('common.reset'), negativeText: t('common.cancel'),
    onPositiveClick: () => run(() => api.totpReset(u.username), t('users.twoFactor.done')),
  });
}
</script>

<template>
  <div class="page">
    <div class="bar">
      <div class="ttl">
        <h2>{{ t('users.title') }}</h2>
      </div>
      <NButton type="primary" @click="openCreate">{{ t('users.create') }}</NButton>
    </div>

    <NSpin :show="loading">
      <!-- ── 用户 ── -->
      <div class="card">
        <div class="ch">
          <h3>{{ t('users.accounts.title') }}</h3>
          <span class="hint">
            {{ t('users.accounts.count', { count: users.length }) }}
            <FieldHelp>
              <I18nText k="users.accounts.helpAdmin" tag="p">
                <template #role><b>{{ t('users.roles.admin') }}</b></template>
              </I18nText>
              <I18nText k="users.accounts.helpOperator" tag="p">
                <template #role><b>{{ t('users.roles.operator') }}</b></template>
              </I18nText>
              <I18nText k="users.accounts.helpViewer" tag="p">
                <template #role><b>{{ t('users.roles.viewer') }}</b></template>
              </I18nText>
              <p>{{ t('users.accounts.helpChange') }}</p>
            </FieldHelp>
          </span>
        </div>

        <div class="list">
          <div v-for="u in users" :key="u.username" class="row" :class="{ off: u.disabled }">
            <div class="who">
              <span class="nm mono">{{ u.username }}</span>
              <NTag v-if="u.username === me" size="small" round type="info">{{ t('users.accounts.current') }}</NTag>
              <NTag v-if="u.disabled" size="small" round type="error">{{ t('common.disabled') }}</NTag>
              <NTag v-else-if="u.mustChangePassword" size="small" round type="warning">{{ t('users.accounts.mustChange') }}</NTag>
              <NTag v-if="u.totpEnabled" size="small" round type="success">{{ t('users.twoFactor.tag') }}</NTag>
            </div>
            <div class="meta">
              <span class="muted">{{ t('users.accounts.createdAt', { time: formatTime(u.createdAt) }) }}</span>
            </div>
            <div class="ops">
              <NSelect :value="u.role" :options="roleOptions" size="tiny" class="rolesel"
                       :disabled="u.username === me"
                       @update:value="(r) => run(() => api.setUserRole(u.username, r as Role), t('users.toast.roleUpdated'))" />
              <NButton size="tiny" @click="confirmReset(u)">{{ t('users.accounts.resetPassword') }}</NButton>
              <NButton v-if="canResetTwoFactor(u, me)" size="tiny" @click="confirmResetTwoFactor(u)">
                {{ t('users.twoFactor.action') }}
              </NButton>
              <!-- 自己那行不给停用入口：把自己关在门外没有补救途径 -->
              <NButton v-if="u.username !== me" size="tiny"
                       :type="u.disabled ? 'primary' : 'default'" @click="confirmDisable(u)">
                {{ u.disabled ? t('common.enable') : t('common.disable') }}
              </NButton>
            </div>
          </div>
        </div>

        <p class="note">
          {{ t('users.accounts.noDelete') }}
          <FieldHelp>
            <p>{{ t('users.accounts.noDeleteHelp') }}</p>
            <I18nText k="users.accounts.noDeleteHelpDisable" tag="p">
              <template #disable><b>{{ t('common.disable') }}</b></template>
            </I18nText>
          </FieldHelp>
        </p>
      </div>

      <!-- ── 授权矩阵 ── -->
      <div class="card">
        <div class="ch">
          <h3>{{ t('users.matrix.title') }}</h3>
          <span class="hint">
            {{ t('users.matrix.adminsExcluded') }}
            <FieldHelp>
              <I18nText k="users.matrix.helpView" tag="p">
                <template #view><b>{{ t('users.levels.view') }}</b></template>
                <template #cannotEdit><b>{{ t('users.matrix.cannotEdit') }}</b></template>
              </I18nText>
              <p class="fh-warn">
                <I18nText k="users.matrix.helpLive">
                  <template #noEvents><b>{{ t('users.matrix.noEvents') }}</b></template>
                </I18nText>
              </p>
              <I18nText k="users.matrix.helpOperate" tag="p">
                <template #operate><b>{{ t('users.levels.operate') }}</b></template>
              </I18nText>
              <p>{{ t('users.matrix.helpNone') }}</p>
              <p>{{ t('users.matrix.helpAdmins') }}</p>
            </FieldHelp>
          </span>
        </div>

        <NEmpty v-if="instances.length === 0" :description="t('users.matrix.noInstances')"
                style="padding: 32px 0">
          <template #extra>
            <NButton size="small" @click="router.push({ name: 'instances' })">{{ t('users.matrix.goCreate') }}</NButton>
          </template>
        </NEmpty>

        <NEmpty v-else-if="grantees.length === 0"
                :description="t('users.matrix.onlyAdmins')" style="padding: 32px 0">
          <template #extra><NButton size="small" @click="openCreate">{{ t('users.matrix.createNonAdmin') }}</NButton></template>
        </NEmpty>

        <!-- 实例多时表格自己横向滚动，页面不整体横向溢出 -->
        <div v-else class="matrix">
          <table>
            <thead>
              <tr>
                <th class="corner">{{ t('users.matrix.user') }}</th>
                <th v-for="i in instances" :key="i.id" :title="i.name">
                  <span class="mono">{{ i.id }}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="u in grantees" :key="u.username">
                <th class="uname">
                  <span class="mono">{{ u.username }}</span>
                  <span class="role">{{ roleText(u.role) }}</span>
                </th>
                <td v-for="i in instances" :key="i.id">
                  <NSelect :value="levelOf(u.username, i.id)" :options="levelOptions" size="tiny"
                           :consistent-menu-width="false"
                           @update:value="(v) => setLevel(u.username, i.id, v as GrantLevel | 'none')" />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </NSpin>

    <!-- 新建用户 -->
    <NModal v-model:show="showCreate" preset="card" :title="t('users.create')" style="width: 560px">
      <NForm label-placement="top" size="small">
        <NFormItem>
          <template #label>
            {{ t('users.form.username') }}
            <FieldHelp>
              <I18nText k="users.form.usernameHelpFixed" tag="p">
                <template #fixed><b>{{ t('users.form.fixed') }}</b></template>
              </I18nText>
              <I18nText k="users.form.usernameHelpRules" tag="p">
                <template #chars><code>. _ -</code></template>
                <template #example1><code>lin.wei</code></template>
                <template #example2><code>ops-night</code></template>
              </I18nText>
            </FieldHelp>
          </template>
          <NInput v-model:value="form.username" class="mono" :placeholder="t('users.form.usernamePlaceholder')" />
        </NFormItem>
        <NFormItem>
          <template #label>
            {{ t('users.form.role') }}
            <FieldHelp>
              <I18nText k="users.form.roleHelpScope" tag="p">
                <template #which><b>{{ t('users.form.which') }}</b></template>
              </I18nText>
              <I18nText k="users.form.roleHelpStart" tag="p">
                <template #viewer><b>{{ t('users.roles.viewer') }}</b></template>
              </I18nText>
            </FieldHelp>
          </template>
          <NSelect v-model:value="form.role" :options="roleOptions" />
        </NFormItem>

        <NAlert v-if="form.role === 'admin'" type="warning" :bordered="false" size="small">
          <I18nText k="users.form.adminWarning">
            <template #credentials><b>{{ t('users.form.credentials') }}</b></template>
          </I18nText>
        </NAlert>
      </NForm>
      <template #footer>
        <div class="foot">
          <NButton size="small" @click="showCreate = false">{{ t('common.cancel') }}</NButton>
          <NButton size="small" type="primary" :disabled="!form.username.trim()" @click="submitCreate">
            {{ t('users.form.submit') }}
          </NButton>
        </div>
      </template>
    </NModal>

    <!-- 一次性口令 -->
    <NModal :show="issued !== null" preset="card" :title="t('users.issued.title')" style="width: 480px"
            @update:show="(v) => { if (!v) issued = null; }">
      <NAlert type="warning" :bordered="false" size="small" style="margin-bottom: 12px">
        <I18nText k="users.issued.once">
          <template #once><b>{{ t('users.issued.onceBold') }}</b></template>
        </I18nText>
      </NAlert>
      <div class="pw">
        <span class="mono">{{ issued?.password }}</span>
        <NButton size="tiny" @click="copyPassword">{{ t('common.copy') }}</NButton>
      </div>
      <p class="sub">
        <I18nText k="users.issued.handOver">
          <template #username><b class="mono">{{ issued?.username }}</b></template>
        </I18nText>
      </p>
      <template #footer>
        <div class="foot">
          <NButton size="small" type="primary" @click="issued = null">{{ t('users.issued.ack') }}</NButton>
        </div>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.page { display: flex; flex-direction: column; gap: 18px; }
.bar { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
.bar h2 { margin: 0; font-size: var(--fs-xl); font-weight: 600; }

.card {
  background: var(--surface); border-radius: var(--r); box-shadow: var(--shadow);
  padding: 18px 20px; margin-bottom: 2px;
}
.ch { display: flex; align-items: baseline; gap: 10px; margin-bottom: 12px; }
.ch h3 { margin: 0; font-size: var(--fs-lg); font-weight: 600; }
.hint { font-size: var(--fs-xs); color: var(--muted); }

.list { display: flex; flex-direction: column; }
.row {
  display: flex; align-items: center; gap: 14px; flex-wrap: wrap;
  padding: 10px 0; border-bottom: 1px solid var(--border);
}
.row:last-child { border-bottom: none; }
.row.off .nm { color: var(--muted); text-decoration: line-through; }
.who { display: flex; align-items: center; gap: 8px; min-width: 200px; }
.nm { font-weight: 600; }
.meta { font-size: var(--fs-xs); margin-left: auto; }
.muted { color: var(--muted); }
.ops { display: flex; align-items: center; gap: 8px; }
.rolesel { width: 104px; }
.note { margin: 12px 0 0; font-size: var(--fs-xs); color: var(--muted); }

.matrix { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { padding: 7px 10px; text-align: left; border-bottom: 1px solid var(--border); }
thead th { font-size: var(--fs-xs); font-weight: 600; color: var(--text-2); white-space: nowrap; }
.corner { color: var(--muted); }
.uname { white-space: nowrap; font-weight: 600; }
.uname .role { margin-left: 8px; font-size: var(--fs-xs); font-weight: 400; color: var(--muted); }
td { min-width: 118px; }

.pw {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  background: var(--grey100); border-radius: var(--rs); padding: 12px 14px;
}
.pw span { font-size: var(--fs-lg); font-weight: 600; word-break: break-all; }
.sub { margin: 10px 0 0; font-size: var(--fs-sm); color: var(--text-2); }
.foot { display: flex; justify-content: flex-end; gap: 8px; }
/* 元素选择器一律加类名限定，免得顺着插槽跑进 tooltip 的传送门（12 号文 5.1） */
.page :deep(code) { background: var(--grey100); padding: 1px 5px; border-radius: 4px; }

@media (max-width: 560px) {
  .meta { display: none; }
  .ops { width: 100%; }
}
</style>
