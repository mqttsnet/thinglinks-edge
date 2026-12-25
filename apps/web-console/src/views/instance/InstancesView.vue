<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, h, watch } from 'vue';
import {
  NButton, NModal, NForm, NFormItem, NInput, NDropdown,
  NInputNumber, NSelect, NSpace, NSpin, NEmpty, NAlert, NCheckbox,
  useMessage, useDialog,
} from 'naive-ui';
import { useRouter, useRoute } from 'vue-router';
import { api, ApiError } from '../../api/client';
import type { ImageOption, Instance, PortRecord } from '../../api/types';
import FieldHelp from '../../components/FieldHelp.vue';
import RefreshButton from '../../components/RefreshButton.vue';
import { createRefreshTask } from '../../api/refresh-task';
import EditorAccessDialog from './EditorAccessDialog.vue';
import DeviceHttpBindingsDialog from './DeviceHttpBindingsDialog.vue';
import { editorEntryProps } from './editor-entry';
import { compareImageTags, defaultUpgradeTag, sortImageTags } from './image-versions';
import { can, canOperate, loadPermissions } from '../../api/permissions';
import { t } from '../../i18n/index.ts';
import I18nText from '../../i18n/I18nText.ts';

const router = useRouter();
const route = useRoute();
const editorAccess = ref<InstanceType<typeof EditorAccessDialog>>();
const deviceHttpBindings = ref<InstanceType<typeof DeviceHttpBindingsDialog>>();
const message = useMessage();
const dialog = useDialog();

const instances = ref<Instance[]>([]);
const loading = ref(true);
const refreshing = ref(false);
const refreshError = ref('');
const refreshTask = createRefreshTask();
let timer: number | undefined;

function refresh(quiet = false, replace = false): Promise<void> {
  return refreshTask.run(async current => {
    refreshing.value = true;
    if (!quiet && !instances.value.length) loading.value = true;
    try {
      const response = await api.instances();
      if (!current()) return;
      instances.value = response.instances;
      refreshError.value = '';
      if (typeof route.query.editor === 'string') {
        const target = instances.value.find(instance => instance.id === route.query.editor);
        if (target) editorAccess.value?.open(target);
        const query = { ...route.query }; delete query.editor;
        void router.replace({ query });
      }
    } catch (e) {
      if (current()) refreshError.value = e instanceof ApiError ? e.message : t('instances.refreshFailed');
    } finally {
      if (current()) { loading.value = false; refreshing.value = false; }
    }
  }, replace);
}

onMounted(() => {
  void loadPermissions();
  void refresh();
  timer = window.setInterval(() => void refresh(true), 5000);
});
onUnmounted(() => { refreshTask.dispose(); if (timer) clearInterval(timer); });

// ── 搜索 ────────────────────────────────────────────────

const keyword = ref('');

/**
 * 一条实例的可搜索文本。
 *
 * 端口号与用途也拼进去：现场找实例最常用的线索就是「哪个端口」，
 * 只按名字搜的话，装了十几个实例反而找不到。
 */
function haystack(i: Instance): string {
  return [
    i.name, i.id, i.imageTag, i.adminRoot, i.state,
    i.running ? t('instances.state.running') : t('instances.state.stopped'),
    ...i.ports.flatMap((p) => [String(p.hostPort), String(p.containerPort), p.protocol, p.purpose]),
  ].join(' ').toLowerCase();
}

/** 空格分词后要求全部命中，于是可以「line 1883」这样逐步收窄 */
const filtered = computed(() => {
  const terms = keyword.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return instances.value;
  return instances.value.filter((i) => {
    const hay = haystack(i);
    return terms.every((term) => hay.includes(term));
  });
});

// ── 新建 ────────────────────────────────────────────────

const showCreate = ref(false);
const creating = ref(false);
/**
 * 可选实例版本。来自后端 `ALLOWED_IMAGE_TAGS`，不再前端硬编码 ——
 * 硬编码会与后端白名单漂移，用户选了个后端不认的版本要到提交才失败。
 *
 * 本机没拉取的版本标灰不可选：Docker API **不会自动拉取**
 * （命令行的 docker create 会，容易让人误判），选了必然创建失败。
 */
const imageList = ref<Array<{ tag: string; present: boolean; recommended: boolean }>>([]);
const imageOptions = computed(() => imageList.value.map((i) => ({
  value: i.tag,
  label: i.present
    ? (i.recommended ? t('instances.create.imageRecommended', { tag: i.tag }) : i.tag)
    : t('instances.create.imageMissing', { tag: i.tag }),
  disabled: !i.present,
})));
const missingImages = computed(() => imageOptions.value.filter((o) => o.disabled));
/**
 * 监听网卡。
 *
 * 这里不去枚举宿主网卡：Manager 跑在容器里，os.networkInterfaces() 看到的是
 * 容器自己那几张，不是宿主的 —— 列出来只会误导。所以给两个明确选项加自填。
 */
const HOST_IP_OPTIONS = computed(() => [
  { label: t('instances.create.hostIpLocal'), value: '127.0.0.1' },
  { label: t('instances.create.hostIpAll'), value: '0.0.0.0' },
]);

const PROTOCOLS = [
  { label: 'TCP', value: 'tcp' },
  { label: 'UDP', value: 'udp' },
];

const emptyForm = () => ({
  id: '', name: '', imageTag: '',
  editorPassword: '', confirmEditorPassword: '',
  memoryMb: 512, cpus: 0.5, ports: [] as PortRecord[],
});
const form = ref(emptyForm());
watch(showCreate, visible => { if (!visible) { form.value.editorPassword = ''; form.value.confirmEditorPassword = ''; } });
const recommended = ref<number[]>([]);

/** 新增一行时给个不与现有行冲突的宿主端口建议 */
function nextFreePort(): number {
  const used = new Set(form.value.ports.map((p) => p.hostPort));
  for (const p of recommended.value) if (!used.has(p)) return p;
  const base = form.value.ports.length ? Math.max(...used) + 1 : 30000;
  return base;
}

function addPort() {
  form.value.ports.push({
    hostPort: nextFreePort(), containerPort: 1883, protocol: 'tcp',
    hostIp: '127.0.0.1', purpose: '',
  });
}
const removePort = (i: number) => form.value.ports.splice(i, 1);

async function openCreate() {
  form.value = emptyForm();
  showCreate.value = true;

  try {
    const { images } = await api.images();
    imageList.value = images.map((i, idx) => ({ tag: i.tag, present: i.present, recommended: idx === 0 }));
    // 默认选第一个可用的，而不是第一个 —— 否则默认值可能就是灰的
    const first = images.find((i) => i.present);
    if (first) form.value.imageTag = first.tag;
  } catch { imageList.value = []; }

  try {
    const spec = (await api.recommendPorts(8)).recommended;
    // 推荐接口回的是 "30000-30007" 这种区间串，这里摊平成候选池
    const m = /^(\d+)-(\d+)$/.exec(spec);
    recommended.value = m
      ? Array.from({ length: Number(m[2]) - Number(m[1]) + 1 }, (_, i) => Number(m[1]) + i)
      : spec ? [Number(spec)] : [];
  } catch { recommended.value = []; }
}

async function submitCreate() {
  if (form.value.editorPassword.length < 12 || new TextEncoder().encode(form.value.editorPassword).length > 72) {
    message.error(t('instances.create.passwordLength')); return;
  }
  if (form.value.editorPassword !== form.value.confirmEditorPassword) {
    message.error(t('instances.create.passwordMismatch')); return;
  }
  creating.value = true;
  try {
    await api.createInstance({
      id: form.value.id.trim(),
      name: form.value.name.trim(),
      imageTag: form.value.imageTag,
      memoryMb: form.value.memoryMb,
      cpus: form.value.cpus,
      editorPassword: form.value.editorPassword,
      ports: form.value.ports.map((p) => ({ ...p, purpose: p.purpose.trim() })),
    });
    showCreate.value = false;
    form.value.editorPassword = ''; form.value.confirmEditorPassword = '';
    message.success(t('instances.create.created'));
    await refresh(false, true);
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('instances.create.failed'));
  } finally {
    creating.value = false;
  }
}

// ── 操作 ────────────────────────────────────────────────

async function act(fn: () => Promise<void>, ok: string) {
  try { await fn(); message.success(ok); await refresh(false, true); }
  catch (e) { message.error(e instanceof ApiError ? e.message : t('common.operationFailed')); }
}

function confirmRemove(inst: Instance) {
  const removeData = ref(false);
  dialog.warning({
    title: t('instances.remove.title', { name: inst.name }),
    content: () => h('div', [
      h('p', t('instances.remove.body')),
      h(NCheckbox, {
        checked: removeData.value,
        'onUpdate:checked': (v: boolean) => { removeData.value = v; },
      }, { default: () => t('instances.remove.withData') }),
    ]),
    positiveText: t('instances.remove.confirm'),
    negativeText: t('common.cancel'),
    onPositiveClick: () => act(() => api.removeInstance(inst.id, removeData.value), removeData.value ? t('instances.remove.removedWithData') : t('instances.remove.removedKeepData')),
  });
}

/**
 * 换镜像版本。
 *
 * 界面要替现场把三件事说清楚，因为它们都不是能猜出来的：
 *
 *   1. **什么会保留** —— 流程、账号、端口、访问地址都不动。不说的话，
 *      现场多半不敢点，转而去删了重建，那才真会丢东西
 *   2. **什么会中断** —— 实例要重启，正在跑的采集会断几秒
 *   3. **升级不检查流程兼容性** —— Node-RED 碰到不认识的节点类型**不报错**，
 *      表现是「升完了、跑着呢、就是不出数」。这一条必须在点之前讲
 *
 * 本机没有的镜像在下拉里显示但不可选：让人看见「有这个版本，只是没拉下来」，
 * 比列表里干脆没有它更好排查 —— 后者会让人怀疑是不是自己记错了版本号。
 */
async function upgradeImage(inst: Instance) {
  let images: ImageOption[];
  try {
    images = (await api.images()).images;
  } catch {
    message.error(t('instances.upgrade.listFailed'));
    return;
  }
  const options = sortImageTags(images)
    .filter((i) => i.tag !== inst.imageTag)
    .map((i) => ({
      label: i.present ? i.tag : t('instances.upgrade.imageMissing', { tag: i.tag }),
      value: i.tag,
      disabled: !i.present,
    }));
  if (options.every((o) => o.disabled)) {
    dialog.warning({
      title: t('instances.upgrade.title', { id: inst.id }),
      content: t('instances.upgrade.noImages'),
      positiveText: t('common.gotIt'),
    });
    return;
  }

  const picked = ref(defaultUpgradeTag(images, inst.imageTag));
  const downgrade = () => picked.value !== null && compareImageTags(picked.value, inst.imageTag) < 0;
  dialog.warning({
    title: t('instances.upgrade.title', { id: inst.id }),
    content: () => h('div', { style: 'display:flex;flex-direction:column;gap:10px' }, [
      h('div', null, [
        h('span', { class: 'muted' }, t('instances.upgrade.currentVersion')),
        h('code', { class: 'mono' }, inst.imageTag),
      ]),
      h(NSelect, {
        value: picked.value, options, placeholder: t('instances.upgrade.noNewer'),
        'onUpdate:value': (v: string) => { picked.value = v; },
      }),
      ...(downgrade() ? [h(NAlert, { type: 'error', bordered: false }, () => t('instances.upgrade.downgrade', { from: inst.imageTag, to: picked.value ?? '' }))] : []),
      h('div', { style: 'font-size:12px;line-height:1.7' }, [
        h('div', null, t('instances.upgrade.keeps')),
        h('div', null, t('instances.upgrade.restarts')),
        h('div', { style: 'color:var(--warning)' }, t('instances.upgrade.noCompatCheck')),
        h('div', { class: 'muted' }, t('instances.upgrade.rollback')),
      ]),
    ]),
    positiveText: t('instances.upgrade.confirm'), negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      if (!picked.value) { message.warning(t('instances.upgrade.pickFirst')); return false; }
      try {
        const r = await api.upgradeInstanceImage(inst.id, picked.value);
        message.success(t('instances.upgrade.upgraded', { from: r.from, to: r.to }));
        await refresh(false, true);
      } catch (e) {
        // 后端失败时已经回滚并把实例跑起来了，措辞不要让人以为实例没了
        message.error(e instanceof ApiError ? e.message : t('instances.upgrade.failed'));
      }
    },
  });
}

/**
 * 同镜像重建。
 *
 * 网络隔离启用前建的实例缺少执行策略注入的启动门禁，启动和重启都会被拒绝；
 * 这里给现场一个不换版本、不删数据的恢复入口。运行状态由后端保持原样。
 */
function rebuild(inst: Instance) {
  dialog.warning({
    title: t('instances.rebuild.title', { id: inst.id }),
    content: () => h('div', { style: 'display:flex;flex-direction:column;gap:6px;font-size:12px;line-height:1.7' }, [
      h('div', null, t('instances.rebuild.intro', { tag: inst.imageTag })),
      h('div', null, t('instances.rebuild.keeps')),
      h('div', null, t('instances.rebuild.restarts')),
      h('div', { class: 'muted' }, t('instances.rebuild.rollback')),
    ]),
    positiveText: t('instances.rebuild.confirm'), negativeText: t('common.cancel'),
    onPositiveClick: () => act(() => api.rebuildInstance(inst.id), t('instances.rebuild.rebuilt')),
  });
}

function resetPassword(inst: Instance) {
  dialog.info({
    title: t('instances.reset.title', { id: inst.id }),
    content: t('instances.reset.body'),
    positiveText: t('common.reset'), negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      try {
        const { password } = await api.resetCredential(inst.id, 'admin');
        dialog.success({
          title: t('instances.reset.newPasswordTitle'),
          content: () => h('code', { class: 'mono', style: 'word-break:break-all' }, password),
          positiveText: t('instances.reset.recorded'),
        });
        await refresh(false, true);
      } catch (e) {
        message.error(e instanceof ApiError ? e.message : t('instances.reset.failed'));
      }
    },
  });
}

const stateTag = (i: Instance) =>
  i.running ? { type: 'success' as const, text: t('instances.state.running') }
  : i.state === 'exited' ? { type: 'error' as const, text: t('instances.state.stopped') }
  : i.state === 'missing' ? { type: 'warning' as const, text: t('instances.state.missing') }
  : { type: 'default' as const, text: i.state };

/** 端口摘要：行内只显示第一条，其余折成 +N，完整列表挂在 title 上 */
function portLabel(i: Instance): string {
  const first = i.ports[0];
  if (!first) return '';
  const rest = i.ports.length - 1;
  return `${first.hostPort}\u2192${first.containerPort}` + (rest > 0 ? ` +${rest}` : '');
}

function portTitle(i: Instance): string {
  return i.ports
    .map((p) => `${p.hostIp}:${p.hostPort}\u2192${p.containerPort}/${p.protocol}`
      + (p.purpose ? `  ${p.purpose}` : ''))
    .join('\n');
}

/* 低频且有破坏性的两项收进「更多」：行高是按最常用的三个操作定的，
   全摆出来就又回到原先那种一屏放不下几个实例的样子 */
/*
 * 按权限裁剪。只读用户看到一个点了必然「权限不足」的菜单，
 * 会以为系统坏了 —— 少显示比多显示好（后端仍然逐条判权）。
 */
function moreOptions(inst: Instance) {
  const items: { label: string; key: string; props?: Record<string, string> }[] = [];
  if (canOperate(inst.id)) {
    items.push({ label: t('instances.menu.upgrade'), key: 'upgrade' });
    items.push({ label: t('instances.menu.rebuild'), key: 'rebuild' });
    items.push({ label: t('instances.menu.deviceHttp'), key: 'device-http' });
  }
  if (can('instance:credentials')) items.push({ label: t('instances.menu.resetPassword'), key: 'reset' });
  // 删除是不可逆的，收进菜单后更要保住红色警示 —— 原先它是一个红色按钮
  if (can('instance:delete')) {
    items.push({ label: t('instances.menu.remove'), key: 'remove', props: { style: 'color: var(--error)' } });
  }
  return items;
}

function onMore(key: string | number, inst: Instance): void {
  if (key === 'upgrade') upgradeImage(inst);
  if (key === 'rebuild') rebuild(inst);
  if (key === 'device-http') void deviceHttpBindings.value?.open(inst);
  if (key === 'reset') resetPassword(inst);
  if (key === 'remove') confirmRemove(inst);
}
</script>

<template>
  <div class="page">
    <div class="bar">
      <div class="ttl">
        <h2>{{ t('instances.title') }}</h2>
      </div>
      <div class="tools">
        <NInput v-model:value="keyword" clearable size="small" class="search"
                :placeholder="t('instances.searchPlaceholder')" />
        <RefreshButton :loading="refreshing" :label="t('instances.refreshLabel')" @click="refresh()" />
        <NButton v-if="can('instance:create')" type="primary" @click="openCreate">{{ t('instances.createButton') }}</NButton>
      </div>
    </div>

    <NAlert v-if="refreshError" type="error" :bordered="false">{{ instances.length ? t('instances.refreshErrorKept', { error: refreshError }) : refreshError }}</NAlert>
    <NSpin :show="loading">
      <!-- 空列表有两种成因，说法必须分开：没实例 vs 有实例但没授权给你 -->
      <NEmpty v-if="!loading && !refreshError && instances.length === 0" style="padding: 60px 0"
              :description="can('instance:create') ? t('instances.empty') : t('instances.emptyNoAccess')">
        <template #extra>
          <NButton v-if="can('instance:create')" size="small" @click="openCreate">{{ t('instances.createFirst') }}</NButton>
          <span v-else class="noperm">{{ t('instances.noAccessHint') }}</span>
        </template>
      </NEmpty>

      <template v-else-if="instances.length > 0">
        <NEmpty v-if="filtered.length === 0"
                :description="t('instances.noMatch', { keyword: keyword.trim() })" style="padding: 48px 0">
          <template #extra><NButton size="small" @click="keyword = ''">{{ t('instances.clearSearch') }}</NButton></template>
        </NEmpty>

        <div v-else class="list">
          <div v-for="i in filtered" :key="i.id" class="row">
            <div class="main">
              <div class="l1">
                <span class="dot" :class="`s-${stateTag(i).type}`" />
                <span class="nm">{{ i.name }}</span>
                <span class="id mono">{{ i.id }}</span>
                <span class="st" :class="`t-${stateTag(i).type}`">{{ stateTag(i).text }}</span>
              </div>
              <div class="l2">
                <span class="mono">{{ i.imageTag }}</span>
                <i class="sep" />
                <span class="num">{{ t('instances.resources', { memory: i.memLimit, cpus: i.cpuLimit }) }}</span>
                <i class="sep" />
                <span v-if="i.ports.length" class="mono" :title="portTitle(i)">{{ portLabel(i) }}</span>
                <span v-else class="muted">{{ t('instances.noPorts') }}</span>
                <i class="sep" />
                <span class="mono path" :title="i.adminRoot">{{ i.adminRoot }}</span>
              </div>
            </div>

            <div class="ops">
              <template v-if="canOperate(i.id)">
                <NButton v-if="!i.running" size="tiny" @click="act(() => api.startInstance(i.id), t('instances.started'))">{{ t('instances.start') }}</NButton>
                <NButton v-else size="tiny" @click="act(() => api.stopInstance(i.id), t('instances.stopped'))">{{ t('instances.stop') }}</NButton>
              </template>
              <NButton v-bind="editorEntryProps(router, i)" size="tiny" type="primary">{{ t('instances.openEditor') }}</NButton>
              <NButton size="tiny" @click="router.push(`/instances/${i.id}/logs`)">{{ t('instances.logsButton') }}</NButton>
              <NDropdown v-if="moreOptions(i).length" trigger="click" :options="moreOptions(i)"
                         @select="(k) => onMore(k, i)">
                <NButton size="tiny" quaternary>{{ t('common.more') }}</NButton>
              </NDropdown>
            </div>
          </div>
        </div>

        <div class="count">
          {{ keyword.trim()
            ? t('instances.countMatched', { count: instances.length, matched: filtered.length })
            : t('instances.count', { count: instances.length }) }}
        </div>
      </template>
    </NSpin>

    <EditorAccessDialog ref="editorAccess" />
    <DeviceHttpBindingsDialog ref="deviceHttpBindings" />
    <NModal v-model:show="showCreate" preset="card" :title="t('instances.createButton')" style="max-width: 780px">
      <NForm label-placement="top">
        <div class="field-row">
          <NFormItem>
            <template #label>
              {{ t('instances.create.idLabel') }}
              <FieldHelp>
                <p><I18nText k="instances.create.idHelpFixed"><template #fixed><b>{{ t('instances.create.idHelpFixedBold') }}</b></template></I18nText></p>
                <p><I18nText k="instances.create.idHelpRule">
                  <template #a><code>line-a</code></template><template #b><code>oven-2</code></template>
                </I18nText></p>
                <p>{{ t('instances.create.idHelpName') }}</p>
              </FieldHelp>
            </template>
            <NInput v-model:value="form.id" placeholder="line-a" class="mono" />
          </NFormItem>
          <NFormItem>
            <template #label>
              {{ t('common.name') }}
              <FieldHelp>
                <p><I18nText k="instances.create.nameHelpDisplay"><template #editable><b>{{ t('instances.create.nameHelpDisplayBold') }}</b></template></I18nText></p>
                <p>{{ t('instances.create.nameHelpExample') }}</p>
              </FieldHelp>
            </template>
            <NInput v-model:value="form.name" :placeholder="t('instances.create.namePlaceholder')" />
          </NFormItem>
        </div>
        <NFormItem>
          <template #label>
            {{ t('instances.create.versionLabel') }}
            <FieldHelp>
              <p><I18nText k="instances.create.versionHelpImage"><template #rebuild><b>{{ t('instances.create.versionHelpImageBold') }}</b></template></I18nText></p>
              <p>{{ t('instances.create.versionHelpAllowed') }}</p>
              <p>{{ t('instances.create.versionHelpRecommended') }}</p>
            </FieldHelp>
          </template>
          <NSelect v-model:value="form.imageTag" :options="imageOptions" />
          <template v-if="missingImages.length" #feedback>
            <span class="hint">
              {{ t('instances.create.imagesMissingHint', { tags: missingImages.map((o) => o.value).join(t('common.listSeparator')) }) }}
              <FieldHelp>
                <p><I18nText k="instances.create.imagesMissingHelp">
                  <template #pull><code>{{ t('instances.create.pullCommand') }}</code></template>
                  <template #save><code>docker save</code></template><template #load><code>docker load</code></template>
                </I18nText></p>
              </FieldHelp>
            </span>
          </template>
        </NFormItem>
        <div class="field-row">
          <NFormItem required>
            <template #label>
              {{ t('instances.create.editorPassword') }}
              <FieldHelp>{{ t('instances.create.editorPasswordHelp') }}</FieldHelp>
            </template>
            <NInput v-model:value="form.editorPassword" type="password" show-password-on="click"
              autocomplete="new-password" :placeholder="t('instances.create.editorPasswordPlaceholder')" />
          </NFormItem>
          <NFormItem :label="t('instances.create.confirmEditorPassword')" required>
            <NInput v-model:value="form.confirmEditorPassword" type="password" show-password-on="click"
              autocomplete="new-password" :placeholder="t('instances.create.confirmEditorPasswordPlaceholder')" />
          </NFormItem>
        </div>
        <div class="field-row">
          <NFormItem>
            <template #label>
              {{ t('instances.create.memoryLabel') }}
              <FieldHelp>
                <p><I18nText k="instances.create.memoryHelpHard"><template #hard><b>{{ t('instances.create.memoryHelpHardBold') }}</b></template></I18nText></p>
                <p>{{ t('instances.create.memoryHelpTypical') }}</p>
                <p>{{ t('instances.create.memoryHelpDefault') }}</p>
              </FieldHelp>
            </template>
            <NInputNumber v-model:value="form.memoryMb" :min="64" :step="128" style="width:100%" />
          </NFormItem>
          <NFormItem>
            <template #label>
              {{ t('instances.create.cpuLabel') }}
              <FieldHelp>
                <p><I18nText k="instances.create.cpuHelpCores"><template #example><code>0.5</code></template></I18nText></p>
                <p class="fh-warn"><I18nText k="instances.create.cpuHelpTooLow"><template #noError><b>{{ t('instances.create.noError') }}</b></template></I18nText></p>
              <p>{{ t('instances.create.cpuHelpTotal') }}</p>
              </FieldHelp>
            </template>
            <NInputNumber v-model:value="form.cpus" :min="0.1" :step="0.1" style="width:100%" />
          </NFormItem>
        </div>
        <NFormItem>
          <template #label>
            {{ t('instances.create.portsLabel') }}
            <FieldHelp>
              <p><I18nText k="instances.create.portsHelpWhen"><template #inbound><b>{{ t('instances.create.portsHelpWhenBold') }}</b></template></I18nText></p>
              <p><I18nText k="instances.create.portsHelpEditor"><template #noNeed><b>{{ t('instances.create.portsHelpEditorBold') }}</b></template></I18nText></p>
              <p>{{ t('instances.create.portsHelpRows') }}</p>
            </FieldHelp>
          </template>
          <NSpace vertical style="width:100%">
            <div v-if="form.ports.length" class="port-head">
              <span>
                {{ t('instances.create.hostPort') }}
                <FieldHelp>
                  <p><I18nText k="instances.create.hostPortHelpThis"><template #this><b>{{ t('instances.create.hostPortHelpThisBold') }}</b></template></I18nText></p>
                  <p><I18nText k="instances.create.hostPortHelpRange"><template #env><code>INSTANCE_PORT_MIN/MAX</code></template></I18nText></p>
                </FieldHelp>
              </span>
              <span></span>
              <span>
                {{ t('instances.create.containerPort') }}
                <FieldHelp>
                  <p><I18nText k="instances.create.containerPortHelpInside"><template #inside><b>{{ t('instances.create.containerPortHelpInsideBold') }}</b></template></I18nText></p>
                  <p><I18nText k="instances.create.containerPortHelpExamples">
                    <template #mqtt><code>1883</code></template><template #modbus><code>502</code></template><template #opcua><code>4840</code></template>
                  </I18nText></p>
                  <p class="fh-warn"><I18nText k="instances.create.containerPortHelpNoListener"><template #noError><b>{{ t('instances.create.noError') }}</b></template></I18nText></p>
                </FieldHelp>
              </span>
              <span>{{ t('instances.create.protocol') }}</span>
              <span>
                {{ t('instances.create.hostIp') }}
                <FieldHelp>
                  <p><b>{{ t('instances.create.hostIpHelpKey') }}</b></p>
                  <p><I18nText k="instances.create.hostIpHelpLocal"><template #option><code>{{ t('instances.create.hostIpLocal') }}</code></template></I18nText></p>
                  <p><I18nText k="instances.create.hostIpHelpAll"><template #option><code>{{ t('instances.create.hostIpAll') }}</code></template></I18nText></p>
                  <p><I18nText k="instances.create.hostIpHelpSpecific"><template #tip><b>{{ t('instances.create.hostIpHelpSpecificBold') }}</b></template></I18nText></p>
                </FieldHelp>
              </span>
              <span>{{ t('instances.create.purpose') }}</span><span></span>
            </div>
            <div v-for="(p, i) in form.ports" :key="i" class="port-row">
              <NInputNumber v-model:value="p.hostPort" :min="1" :max="65535"
                            size="small" :show-button="false" placeholder="30000" />
              <span class="arrow">→</span>
              <NInputNumber v-model:value="p.containerPort" :min="1" :max="65535"
                            size="small" :show-button="false" placeholder="1883" />
              <NSelect v-model:value="p.protocol" :options="PROTOCOLS" size="small" />
              <!-- consistent-menu-width=false：列宽只有 142px，下拉菜单跟着截断
                   会让「所有网卡 0.0.0.0」显示成「所有网卡 0.0...」，选之前看不清 -->
              <NSelect v-model:value="p.hostIp" :options="HOST_IP_OPTIONS"
                       size="small" filterable tag placeholder="127.0.0.1"
                       :consistent-menu-width="false" />
              <NInput v-model:value="p.purpose" size="small" placeholder="MQTT broker" />
              <NButton quaternary size="small" @click="removePort(i)">{{ t('instances.create.removePort') }}</NButton>
            </div>

            <NSpace align="center" :size="10">
              <NButton dashed size="small" @click="addPort">{{ t('instances.create.addPort') }}</NButton>
              <span v-if="!form.ports.length" class="hint">
              {{ t('instances.create.noPortsHint') }}
              </span>
            </NSpace>

            <NAlert v-if="form.ports.some((p) => p.hostIp === '0.0.0.0')"
                    type="warning" :bordered="false" size="small">
              <I18nText k="instances.create.allInterfacesWarning"><template #all><b>{{ t('instances.create.allInterfacesWarningBold') }}</b></template></I18nText>
            </NAlert>
          </NSpace>
        </NFormItem>
        <NAlert type="info" :bordered="false" style="margin-top:4px">
          {{ t('instances.create.keepPassword') }}
        </NAlert>
      </NForm>
      <template #footer>
        <NSpace justify="end">
          <NButton @click="showCreate = false">{{ t('common.cancel') }}</NButton>
          <NButton type="primary" :loading="creating" @click="submitCreate">{{ t('instances.create.submit') }}</NButton>
        </NSpace>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.noperm { font-size: var(--fs-sm); color: var(--muted); }
.page { display: flex; flex-direction: column; gap: 18px; }
/* 窄屏时整块工具区换行，而不是把标题挤成三行 */
.bar { display: flex; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.ttl { min-width: 220px; }
.bar h2 { margin: 0; font-size: var(--fs-xl); font-weight: 600; }
.tools { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-left: auto; }
.search { width: 250px; max-width: 100%; }
.muted { color: var(--muted); }
.hint { font-size: var(--fs-xs); color: var(--muted); line-height: 1.6; }
.field-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 14px; }
@media (max-width: 560px) { .field-row { grid-template-columns: 1fr; } }

/*
 * 实例列表：一行一个实例。
 *
 * 原先是一实例一张卡片，四行标签值加一排按钮，一个实例就吃掉小半屏 ——
 * 现场装十几个实例时要翻好几页才看得全。这里压成两行文字：
 * 第一行身份（状态点 + 名称 + ID + 状态），第二行关键参数横排。
 * 完整端口列表与访问路径改挂 title，需要时悬停即可，不占常驻版面。
 */
.list { display: flex; flex-direction: column; gap: 8px; }
.row {
  display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
  padding: 10px 14px;
  background: var(--surface); border-radius: var(--rs); box-shadow: var(--shadow);
}
.row:hover { background: var(--hover); }
.main { flex: 1; min-width: 260px; }
.l1 { display: flex; align-items: center; gap: 8px; }
.l2 {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  margin-top: 3px; font-size: var(--fs-xs); color: var(--text-2);
}
.sep { width: 1px; height: 10px; background: var(--border); flex: none; }
.dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--muted); }
.dot.s-success { background: var(--success); }
.dot.s-error { background: var(--error); }
.dot.s-warning { background: var(--warning); }
.nm { font-size: var(--fs-md); font-weight: 600; }
.id { color: var(--muted); }
.st { font-size: var(--fs-xs); color: var(--muted); }
.st.t-success { color: var(--success); }
.st.t-error { color: var(--error); }
.st.t-warning { color: var(--warning); }
/* 路径可能很长，截断而不是把整行撑开 */
.path { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ops { display: flex; gap: 6px; align-items: center; }
.count { font-size: var(--fs-xs); color: var(--muted); }

/* 端口映射表：七列固定栅格，表头与数据行用同一套列宽才对得齐 */
.port-head, .port-row {
  display: grid;
  grid-template-columns: 88px 12px 88px 72px 142px minmax(120px, 1fr) 48px;
  gap: 8px;
  align-items: center;
}
.port-head {
  font-size: var(--fs-xs);
  color: var(--muted);
  padding: 0 2px;
}
.arrow { color: var(--muted); text-align: center; }

/* 窄屏下不横向挤压，改为每行一块卡片 */
@media (max-width: 620px) {
  .port-head { display: none; }
  .port-row {
    grid-template-columns: 1fr 1fr;
    padding: 10px;
    border: 1px solid var(--border);
    border-radius: var(--rs);
  }
  .arrow { display: none; }
}
/* 限定在 .hint 内：scoped 样式会跟着插槽内容跑进 tooltip 的传送门，
   裸 code 选择器会把提示框里的示例值刷成白底白字（实测不可见） */
.hint code { background: var(--grey100); padding: 1px 5px; border-radius: 4px; }
</style>
