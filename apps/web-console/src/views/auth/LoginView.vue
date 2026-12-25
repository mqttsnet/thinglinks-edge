<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { NCard, NForm, NFormItem, NInput, NButton, NAlert, useMessage } from 'naive-ui';
import type { SetupState } from '../../api/types';
import { api, ApiError } from '../../api/client';
import ProductLogo from '../../product/ProductLogo.vue';
import ProductCopyright from '../../product/ProductCopyright.vue';
import { useProduct } from '../../product/useProduct';
import { loginDestination } from '../../auth/navigation';
import { LOCALES, locale, setLocale, t, serverText } from '../../i18n/index.ts';

const router = useRouter();
const route = useRoute();
const message = useMessage();
const { product, loadProduct } = useProduct();

const username = ref('admin');
const password = ref('');
const busy = ref(false);

/** 首次登录必须改密，改完才放行 */
const mustChange = ref(route.query['mustChange'] === '1');
const oldPassword = ref('');
const newPassword = ref('');
const newPassword2 = ref('');

/**
 * 第二因子。
 *
 * `ticket` 不是会话 —— 口令过了但还没放行时，后端**不下发任何 Cookie**，
 * 只给这张一次性票据。所以这一步失败或离开，用户仍然是未登录状态。
 */
const ticket = ref('');
const code = ref('');
const needCode = ref(false);

/**
 * 首次设置。
 *
 * 全新部署上一个账号都没有，这时显示的是「创建管理员」而不是登录 ——
 * 口令由用户自己定，不再走「随机生成打进日志、你去 docker logs 里翻」那一套。
 */
const setup = ref<SetupState | null>(null);
const setupName = ref('admin');
const setupPw = ref('');
const setupPw2 = ref('');
const setupInstallToken = ref('');
const needSetup = computed(() => setup.value?.needed === true);
/** 窗口剩余分钟。0 表示不限时，界面就不提这回事 */
const setupLeftMin = computed(() =>
  (setup.value && setup.value.expiresInSec > 0 ? Math.ceil(setup.value.expiresInSec / 60) : 0));

onMounted(async () => {
  void loadProduct();
  // 先问要不要首次设置：全新部署上连登录表单都不该出现
  try {
    setup.value = await api.setupState();
  } catch { /* 拿不到就按常规登录页处理 */ }
  if (needSetup.value) return;

  try {
    const { user } = await api.me();
    if (user.mustChangePassword) mustChange.value = true;
    else await router.replace(loginDestination(route.query['redirect']));
  } catch { /* 未登录，停在登录页 */ }
});

async function submitSetup() {
  if (setupPw.value !== setupPw2.value) {
    message.error(t('login.mismatch'));
    return;
  }
  busy.value = true;
  try {
    // 设置成功即已登录，不必再输一遍刚定好的口令
    await api.setup(setupName.value.trim(), setupPw.value, setupInstallToken.value || undefined);
    message.success(t('login.adminCreated'));
    await router.replace(loginDestination(route.query['redirect']));
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('login.createFailed'));
    // 窗口过期这类状态会变，重新取一次让界面跟上
    try { setup.value = await api.setupState(); } catch { /* 保持原样 */ }
  } finally {
    busy.value = false;
  }
}

async function signIn() {
  busy.value = true;
  try {
    const r = await api.login(username.value, password.value);
    if (r.mfa) {
      ticket.value = r.ticket;
      needCode.value = true;
      code.value = '';
      return;
    }
    await afterLogin(r.user.mustChangePassword);
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('login.signInFailed'));
  } finally {
    busy.value = false;
  }
}

async function submitCode() {
  busy.value = true;
  try {
    const { user } = await api.loginSecondFactor(ticket.value, code.value);
    needCode.value = false;
    await afterLogin(user.mustChangePassword);
  } catch (e) {
    code.value = '';
    message.error(e instanceof ApiError ? e.message : t('login.verifyFailed'));
  } finally {
    busy.value = false;
  }
}

/** 两条登录路径的共同收尾：要么去改密，要么进主界面 */
async function afterLogin(mustChangePassword: boolean) {
  if (mustChangePassword) {
    mustChange.value = true;
    oldPassword.value = password.value;
    message.warning(t('login.changeFirst'));
  } else {
    await router.replace(loginDestination(route.query['redirect']));
  }
}

/** 放弃第二步：票据丢掉，回到用户名口令。此时本来就还没有会话 */
function cancelCode() {
  needCode.value = false;
  ticket.value = '';
  code.value = '';
  password.value = '';
}

async function submitChange() {
  if (newPassword.value !== newPassword2.value) {
    message.error(t('login.newMismatch'));
    return;
  }
  busy.value = true;
  try {
    await api.changePassword(oldPassword.value, newPassword.value);
    // 后端改密后会踢下线，需重新登录
    mustChange.value = false;
    password.value = '';
    message.success(t('login.changed'));
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('login.changeFailed'));
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="wrap">
    <NCard class="card" :bordered="false">
      <div class="brand">
        <ProductLogo :size="52" />
        <div>
          <h1>{{ product?.name || t('common.console') }}</h1>
          <span class="sub">{{ serverText(product?.tagline) }}</span>
        </div>
      </div>

      <template v-if="needSetup">
        <NAlert v-if="setup?.expired" type="error" :bordered="false" style="margin: 16px 0">
          {{ t('login.setupExpired', { flag: 'SETUP_WINDOW_MIN' }) }}
        </NAlert>
        <NAlert v-else-if="setup?.installTokenConfigured === false" type="warning" :bordered="false" style="margin: 16px 0">
          {{ t('login.setupNoToken') }}
        </NAlert>
        <NAlert v-else type="info" :bordered="false" style="margin: 16px 0">
          {{ t('login.setupIntro') }}
          <!-- 限时是可选加固，默认关着，开了才提这回事 -->
          <template v-if="setupLeftMin > 0">
            {{ t('login.setupDeadline', { minutes: setupLeftMin }) }}
          </template>
        </NAlert>
        <NForm v-if="!setup?.expired && setup?.installTokenConfigured !== false" class="form" @submit.prevent="submitSetup">
          <NFormItem :label="t('login.adminUsername')">
            <NInput v-model:value="setupName" placeholder="admin" />
          </NFormItem>
          <NFormItem :label="t('login.password')">
            <NInput v-model:value="setupPw" type="password" show-password-on="click"
                    :placeholder="t('login.atLeast12')" />
          </NFormItem>
          <NFormItem :label="t('login.confirmPassword')">
            <NInput v-model:value="setupPw2" type="password"
                    @keyup.enter="submitSetup" />
          </NFormItem>
          <NFormItem v-if="setup?.requiresInstallToken" :label="t('login.installToken')">
            <NInput v-model:value="setupInstallToken" type="password" show-password-on="click"
                    :placeholder="t('login.installTokenPlaceholder')" @keyup.enter="submitSetup" />
          </NFormItem>
          <NButton type="primary" block :loading="busy" @click="submitSetup">{{ t('login.createAndEnter') }}</NButton>
        </NForm>
      </template>

      <template v-else-if="needCode">
        <NAlert type="info" :bordered="false" style="margin: 16px 0">
          {{ t('login.codeIntro') }}
        </NAlert>
        <NForm class="form" @submit.prevent="submitCode">
          <NFormItem :label="t('login.code')">
            <!-- inputmode 让手机弹数字键盘；恢复码是字母数字，所以不限制 type -->
            <NInput
              v-model:value="code" :placeholder="t('login.codePlaceholder')"
              autofocus inputmode="numeric" autocomplete="one-time-code"
              @keyup.enter="submitCode" />
          </NFormItem>
          <NButton type="primary" block :loading="busy" @click="submitCode">{{ t('login.verifyAndSignIn') }}</NButton>
          <NButton quaternary block style="margin-top: 8px" @click="cancelCode">{{ t('common.back') }}</NButton>
        </NForm>
      </template>

      <template v-else-if="!mustChange">
        <NForm class="form" @submit.prevent="signIn">
          <NFormItem :label="t('login.username')"><NInput v-model:value="username" placeholder="admin" /></NFormItem>
          <NFormItem :label="t('login.password')">
            <NInput v-model:value="password" type="password" show-password-on="click"
                    :placeholder="t('login.passwordPlaceholder')" @keyup.enter="signIn" />
          </NFormItem>
          <NButton type="primary" block :loading="busy" @click="signIn">{{ t('login.signIn') }}</NButton>
        </NForm>
      </template>

      <template v-else>
        <NAlert type="warning" :bordered="false" style="margin: 16px 0">
          {{ t('login.mustChangeIntro') }}
        </NAlert>
        <NForm class="form" @submit.prevent="submitChange">
          <NFormItem :label="t('login.oldPassword')"><NInput v-model:value="oldPassword" type="password" /></NFormItem>
          <NFormItem :label="t('login.newPassword')">
            <NInput v-model:value="newPassword" type="password" :placeholder="t('login.atLeast12')" />
          </NFormItem>
          <NFormItem :label="t('login.confirmNewPassword')"><NInput v-model:value="newPassword2" type="password" /></NFormItem>
          <NButton type="primary" block :loading="busy" @click="submitChange">{{ t('login.changeAndContinue') }}</NButton>
        </NForm>
      </template>

      <div class="copy"><ProductCopyright /></div>
      <nav class="langs" :aria-label="t('login.language')">
        <button v-for="item in LOCALES" :key="item.value" type="button"
                :class="{ on: locale === item.value }" :aria-pressed="locale === item.value"
                @click="setLocale(item.value)">{{ item.label }}</button>
      </nav>
    </NCard>
  </div>
</template>

<style scoped>
.wrap {
  min-height: 100vh; display: grid; place-items: center; padding: 24px;
  background: var(--bg);
}
.card { width: 100%; max-width: 404px; border-radius: var(--r); box-shadow: var(--shadow-pop); }
.brand { display: flex; align-items: center; gap: 12px; }
.brand > div { min-width: 0; }
.brand h1 { margin: 0; font-size: var(--fs-lg); font-weight: 600; overflow-wrap: anywhere; }
.brand .sub { font-size: var(--fs-xs); color: var(--muted); }
.form { margin-top: 20px; }
.langs { display: flex; justify-content: center; gap: 4px; margin-top: 10px; }
.langs button {
  border: 0; background: none; padding: 2px 8px; border-radius: var(--r-sm, 6px);
  font: inherit; font-size: var(--fs-xs); color: var(--text-2); cursor: pointer;
}
.langs button:hover { color: var(--text); }
.langs button.on { color: var(--primary); font-weight: 600; }
.copy { display: flex; justify-content: center; text-align: center; margin: 22px 0 0; font-size: var(--fs-xs); color: var(--text-2); }
</style>
