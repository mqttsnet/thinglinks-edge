<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { NButton, NModal, NAlert, NDropdown, NBadge, NBreadcrumb, NBreadcrumbItem, useMessage } from 'naive-ui';
import type { DropdownOption } from 'naive-ui';
import { api } from '../api/client';
import { alertsApi } from '../api/system-settings-api';
import { alarmsApi } from '../api/alarms-api';
import { can, clearPermissions, loadPermissions } from '../api/permissions';
import ReleaseNotes from '../components/ReleaseNotes.vue';
import ProductLogo from '../product/ProductLogo.vue';
import ProductCopyright from '../product/ProductCopyright.vue';
import GithubIcon from '../product/GithubIcon.vue';
import { useProduct } from '../product/useProduct';
import { NAV_GROUPS, breadcrumbFor } from './navigation';
import DisplayPreferences from './DisplayPreferences.vue';
import { gatewayTimeZone, t, serverText } from '../i18n/index.ts';

const router = useRouter();
const route = useRoute();
const message = useMessage();
const username = ref('');
const { product, loadProduct } = useProduct();

/**
 * 窄屏降级为图标栏，绝不隐藏导航 ——
 * 隐藏等于让用户无法导航，原型阶段踩过这个坑。
 */
const collapsed = ref(localStorage.getItem('tle-side') === '1');
function toggleSide() {
  collapsed.value = !collapsed.value;
  localStorage.setItem('tle-side', collapsed.value ? '1' : '0');
}

/**
 * 逐项过滤，再丢掉空组。
 *
 * 组级和条目级都要判：组级用于整块只对某类人开放；条目级用于同一组里
 * 各项权限不同（备份要 backup:run，用户管理要 user:manage，运维只有前者）。
 * 只判组级会把运维能用的「备份」一起藏掉。权限没取到时按「看不到」处理。
 */
const navGroups = computed(() =>
  NAV_GROUPS
    .filter((g) => !g.need || can(g.need))
    .map((g) => ({ ...g, items: g.items.filter((i) => !i.need || can(i.need)) }))
    .filter((g) => g.items.length > 0));

const crumbs = computed(() => breadcrumbFor(NAV_GROUPS, typeof route.name === 'string' ? route.name : undefined));
const initial = computed(() => (username.value.trim()[0] ?? '?').toUpperCase());

/**
 * 顶栏铃铛 = 运维告警 + 点位告警。
 * 运维告警含全局资源和实例信息，只有 system:manage 能看；点位告警按实例授权过滤，field:view 即可。
 * 两样都看不了的角色不发请求、不显示铃铛。读不到时保持上次的数，不把「未知」当成 0。
 */
const opsAlerts = ref<number | null>(null);
const pointAlarms = ref<number | null>(null);
const activeAlerts = computed(() => (opsAlerts.value === null && pointAlarms.value === null ? null : (opsAlerts.value ?? 0) + (pointAlarms.value ?? 0)));
let alertTimer: ReturnType<typeof setInterval> | undefined;
async function loadAlerts() {
  await Promise.all([
    can('system:manage') ? alertsApi.summary().then((r) => { opsAlerts.value = r.active; }).catch(() => { /* 保留上次结果 */ }) : undefined,
    can('field:view') ? alarmsApi.summary().then((r) => { pointAlarms.value = r.active; }).catch(() => { /* 保留上次结果 */ }) : undefined,
  ]);
}
/** 有点位告警或看不了运维告警时去告警页，否则去系统设置的运维告警 */
function openAlerts() {
  if ((pointAlarms.value ?? 0) > 0 || !can('system:manage')) void router.push({ name: 'alarms' });
  else void router.push({ name: 'settings', query: { tab: 'alerts' } });
}

/**
 * 版本与升级说明。
 *
 * 弹的是「**已经**更新到了什么」，不是「有新版可用」。
 * 现场做升级的人（实施/运维）和日常用系统的人（作业人员）常常不是同一个，
 * 后者只会发现界面变了却不知道变了什么 —— 升级后的说明才是给他们看的。
 *
 * 只在版本号与上次看到的不同才弹，且看过即记住，不反复打扰。
 */
const SEEN_KEY = 'tle-seen-version';
const version = ref('');
const notes = ref('');
const showNotes = ref(false);
const update = ref<{ outdated?: boolean; latest?: string; url?: string } | null>(null);

onMounted(async () => {
  void loadProduct();
  try {
    const me = await api.me();
    username.value = me.user.username;
    if (me.gateway?.timeZone) gatewayTimeZone.value = me.gateway.timeZone;
  } catch { /* 守卫已处理 */ }
  await loadPermissions();
  void loadAlerts();
  alertTimer = setInterval(() => { if (!document.hidden) void loadAlerts(); }, 60_000);

  try {
    const info = await api.version();
    version.value = info.version;
    if (info.update.enabled && info.update.outdated) update.value = info.update;

    // 首次安装（没有记录过任何版本）不弹 —— 那不是「更新」，是刚装好
    const seen = localStorage.getItem(SEEN_KEY);
    if (seen === null) {
      localStorage.setItem(SEEN_KEY, info.version);
    } else if (seen !== info.version && info.notes.trim() !== '') {
      notes.value = info.notes;
      showNotes.value = true;
    } else if (seen !== info.version) {
      // 该版本没写使用者说明，不弹窗但也要记下，免得下次又判成「变了」
      localStorage.setItem(SEEN_KEY, info.version);
    }
  } catch { /* 版本拿不到不影响使用 */ }
});
onBeforeUnmount(() => { if (alertTimer) clearInterval(alertTimer); });

function dismissNotes() {
  localStorage.setItem(SEEN_KEY, version.value);
  showNotes.value = false;
}

const showPrefs = ref(false);
// computed：切换语言后菜单文字跟着变
const userMenu = computed<DropdownOption[]>(() => [
  { label: t('shell.security'), key: 'security' },
  { label: t('shell.preferences'), key: 'prefs' },
  { type: 'divider', key: 'd1' },
  { label: t('shell.logout'), key: 'logout' },
]);
async function onUserMenu(key: string) {
  if (key === 'security') await router.push({ name: 'settings' });
  else if (key === 'prefs') showPrefs.value = true;
  else if (key === 'logout') await signOut();
}

async function signOut() {
  await api.logout().catch(() => undefined);
  clearPermissions();
  message.success(t('shell.loggedOut'));
  await router.replace('/login');
}
</script>

<template>
  <div class="shell" :class="{ mini: collapsed }">
    <aside>
      <div class="head">
        <ProductLogo :size="32" />
        <div class="name">
          <h1>{{ product?.name || t('common.console') }}</h1>
          <span>{{ serverText(product?.tagline) }}</span>
        </div>
      </div>

      <nav>
        <template v-for="g in navGroups" :key="g.label">
          <div class="lab">{{ t(g.label) }}</div>
          <button v-for="n in g.items" :key="n.name" class="item"
                  :class="{ on: route.name === n.name || (n.name === 'instances' && route.name === 'logs') }"
                  :title="t(n.title)" @click="router.push({ name: n.name })">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"
                 stroke-linecap="round" stroke-linejoin="round"><path :d="n.icon" /></svg>
            <span>{{ t(n.title) }}</span>
          </button>
        </template>
      </nav>

      <div class="product-links" :aria-label="t('shell.productInfo')">
        <a v-if="product?.repositoryUrl" :href="product.repositoryUrl" target="_blank" rel="noopener noreferrer"
           :title="t('shell.openGithub')" :aria-label="t('shell.openGithub')"><GithubIcon /><span>GitHub</span></a>
        <button :class="{ on: route.name === 'about' }" :title="t('shell.aboutProduct')" :aria-label="t('shell.aboutProduct')" @click="router.push({ name: 'about' })">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="10" cy="10" r="7" /><path d="M10 9v5M10 5.5v1.5" /></svg><span>{{ t('nav.about') }}</span>
        </button>
      </div>
      <div class="foot">
        <span class="ver" :title="update?.outdated ? t('shell.newVersion', { version: update.latest ?? '' }) : ''">
          v{{ version || '—' }}<i v-if="update?.outdated" class="dot" />
        </span>
        <a v-if="product?.communityUrl" :href="product.communityUrl" target="_blank" rel="noopener noreferrer">{{ serverText(product.communityName) }} ↗</a>
      </div>
    </aside>

    <main>
      <header>
        <button class="collapse" :title="collapsed ? t('shell.expandNav') : t('shell.collapseNav')"
                :aria-label="collapsed ? t('shell.expandNav') : t('shell.collapseNav')" @click="toggleSide">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
            <path d="M3 5h14M3 10h14M3 15h14" />
          </svg>
        </button>
        <NBreadcrumb v-if="crumbs.length" class="crumbs">
          <NBreadcrumbItem v-for="c in crumbs" :key="c.title" :clickable="!!c.name"
                           @click="c.name && router.push({ name: c.name })">{{ t(c.title) }}</NBreadcrumbItem>
        </NBreadcrumb>
        <div class="spacer" />
        <button v-if="activeAlerts !== null" class="icon-btn"
                :title="activeAlerts ? t('shell.alertsActive', { count: activeAlerts }) : t('shell.alertsNone')"
                :aria-label="t('shell.alerts')" @click="openAlerts">
          <NBadge :value="activeAlerts" :max="99" :show="activeAlerts > 0">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5 8a5 5 0 0 1 10 0c0 4 1.5 5.5 1.5 5.5h-13S5 12 5 8ZM8.3 16.5a1.8 1.8 0 0 0 3.4 0" />
            </svg>
          </NBadge>
        </button>
        <NDropdown :options="userMenu" trigger="click" placement="bottom-end" @select="onUserMenu">
          <button class="user" :aria-label="t('shell.accountMenu')">
            <span class="avatar">{{ initial }}</span>
            <span class="uname">{{ username }}</span>
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="m6 8 4 4 4-4" /></svg>
          </button>
        </NDropdown>
      </header>
      <div class="content"><RouterView /></div>
      <footer><ProductCopyright /></footer>

    <NModal v-model:show="showNotes" preset="card" style="max-width: 560px"
            :title="t('shell.updatedTo', { version })" :mask-closable="false" @close="dismissNotes">
      <NAlert type="success" :bordered="false" style="margin-bottom: 14px">
        {{ t('shell.updatedHint') }}
      </NAlert>
      <ReleaseNotes :source="notes" />
      <template #footer>
        <div style="text-align: right">
          <NButton type="primary" @click="dismissNotes">{{ t('common.gotIt') }}</NButton>
        </div>
      </template>
    </NModal>
    <DisplayPreferences v-model:show="showPrefs" />
    </main>
  </div>
</template>

<style scoped>
.shell { display: grid; grid-template-columns: 232px 1fr; min-height: 100vh; }
aside {
  background: var(--sidebar); border-right: 1px solid var(--border);
  display: flex; flex-direction: column; position: sticky; top: 0; height: 100vh;
}
.head { height: 56px; padding: 0 16px; display: flex; align-items: center; gap: 10px; border-bottom: 1px solid var(--border); }
.name { min-width: 0; line-height: 1.3; }
.name h1 { margin: 0; font-size: var(--fs-md); font-weight: 600; overflow-wrap: anywhere; }
.name span { font-size: var(--fs-xs); color: var(--muted); }
nav { padding: 8px 10px; display: flex; flex-direction: column; gap: 2px; flex: 1; overflow-y: auto; }
.lab { font-size: var(--fs-xs); color: var(--muted); padding: 12px 10px 4px; }
.lab:first-child { padding-top: 4px; }
.item {
  display: flex; align-items: center; gap: 10px; height: 36px; padding: 0 10px; border-radius: var(--rs);
  cursor: pointer; color: var(--text-2); font-size: var(--fs-md);
  border: none; background: none; text-align: left; width: 100%; transition: background .15s, color .15s;
}
.item:hover { background: var(--hover); color: var(--text); }
.item.on { background: var(--l-primary); color: var(--primary); font-weight: 500; }
.item svg { width: 18px; height: 18px; flex: none; }
.item:focus-visible { outline: 2px solid var(--primary); outline-offset: -2px; }
.ver { color: var(--muted); font-size: var(--fs-xs); }
/* 有新版时在版本号后点一个小圆点：不打断操作，但看得见 */
.dot {
  display: inline-block; width: 5px; height: 5px; margin-left: 4px;
  border-radius: 50%; background: var(--warning); vertical-align: 1px;
}
.foot {
  padding: 6px 16px 12px; font-size: var(--fs-xs); line-height: 1.45; color: var(--muted);
  display: flex; justify-content: space-between; gap: 8px;
}
.foot a { color: var(--muted); text-decoration: none; }
.foot a:hover { color: var(--primary); }
.product-links { display: flex; gap: 4px; padding: 8px 10px 0; border-top: 1px solid var(--border); }
.product-links a, .product-links button { display: flex; align-items: center; justify-content: center; gap: 6px; flex: 1; height: 32px; border: 0; border-radius: var(--rs); background: none; color: var(--text-2); cursor: pointer; text-decoration: none; font: inherit; font-size: var(--fs-sm); }
.product-links svg { width: 16px; height: 16px; flex: none; }
.product-links a:hover, .product-links button:hover { background: var(--hover); color: var(--text); }
.product-links .on { background: var(--l-primary); color: var(--primary); }
.product-links :focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }

main { min-width: 0; display: flex; flex-direction: column; }
header {
  position: sticky; top: 0; z-index: 10; height: 56px; padding: 0 24px;
  display: flex; align-items: center; gap: 8px;
  background: var(--surface); border-bottom: 1px solid var(--border);
}
.collapse, .icon-btn {
  width: 32px; height: 32px; border: 0; border-radius: var(--rs); background: none; color: var(--text-2);
  display: grid; place-items: center; cursor: pointer; padding: 0;
}
.collapse { margin-left: -8px; }
.collapse:hover, .icon-btn:hover { background: var(--hover); color: var(--text); }
.collapse svg, .icon-btn svg { width: 18px; height: 18px; display: block; }
.collapse:focus-visible, .icon-btn:focus-visible, .user:focus-visible { outline: 2px solid var(--primary); outline-offset: 1px; }
.crumbs { font-size: var(--fs-sm); }
.spacer { margin-left: auto; }
.user {
  display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 8px 0 4px; margin-left: 4px;
  border: 0; border-radius: var(--rs); background: none; color: var(--text); cursor: pointer; font: inherit;
}
.user:hover { background: var(--hover); }
.avatar {
  width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center;
  background: var(--l-primary); color: var(--primary); font-size: var(--fs-sm); font-weight: 600;
}
.uname { font-size: var(--fs-md); max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.user svg { width: 14px; height: 14px; color: var(--muted); }
.content { padding: 20px 24px 32px; flex: 1; }
footer { padding: 0 24px 20px; font-size: var(--fs-xs); color: var(--muted); }
footer :deep(a) { color: var(--muted); }
footer :deep(a:hover) { color: var(--primary); }

/* 收起或窄屏：降级为图标栏，不隐藏 */
.mini { grid-template-columns: 64px 1fr; }
.mini .name, .mini .foot, .mini .item span { display: none; }
.mini .product-links { flex-direction: column; padding: 8px 10px; }
.mini .product-links span { display: none; }
.mini .head { padding: 0; justify-content: center; }
.mini nav { padding: 8px; }
.mini .item { justify-content: center; padding: 0; }
.mini .lab { text-align: center; padding: 10px 0 4px; }
@media (max-width: 920px) {
  .shell { grid-template-columns: 64px 1fr; }
  .name, .foot, .item span, .uname, .crumbs { display: none; }
  .product-links { flex-direction: column; padding: 8px 10px; }
  .product-links span { display: none; }
  .head { padding: 0; justify-content: center; }
  .collapse { display: none; }
  nav { padding: 8px; }
  .item { justify-content: center; padding: 0; }
  .lab { text-align: center; padding: 10px 0 4px; }
  .content, header, footer { padding-left: 14px; padding-right: 14px; }
}
</style>
